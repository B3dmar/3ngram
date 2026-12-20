// SPDX-License-Identifier: Apache-2.0
// BullMQ wiring. The HARNESS: it constructs the Queue
// + Worker, registers the repeatable job schedulers, dispatches each tick to
// the matching core-backed job runner, and exposes a graceful shutdown. It holds
// NO business logic (hard rule 5) — every job body delegates to src/jobs/*,
// which delegate to @3ngram/core.
//
// One queue, up to five repeatable schedulers (upsertJobScheduler is
// idempotent: a re-deploy upserts the schedule rather than duplicating it). The
// session sweep always runs; the forgetting pass is scheduled only while its
// flag is on. The processor switches on job.name to the right runner.
//
// The session closer, which ran per enqueued run, was removed (issue #673).
// SESSION_CLOSER_ENABLED now only logs a warning at boot, and a closer job left
// in Redis by an older worker completes as a no-op.
import { loadForgettingPassConfig, loadSessionCloserConfig, log } from '@3ngram/config'
import type { BudgetEnforcement } from '@3ngram/core'
import type { Gateway } from '@3ngram/llm'
import { type Job, Queue, Worker } from 'bullmq'
import type { Redis } from 'ioredis'
import { CONSOLIDATION_JOB, runConsolidation } from './jobs/consolidation.js'
import { FORGETTING_PASS_JOB, runForgettingPassJob } from './jobs/forgetting-pass.js'
import { GC_CLIENTS_JOB, runGcClients } from './jobs/gc-clients.js'
import { runSessionSweep, SESSION_SWEEP_JOB } from './jobs/session-sweep.js'
import { runSurfacing, SURFACING_JOB } from './jobs/surfacing.js'
import { buildModelDeps, warnCloserRemoved } from './model-deps.js'

/** The single BullMQ queue the worker service owns. */
export const QUEUE_NAME = 'admin-maintenance'

/**
 * Cron schedules for the three repeatable jobs (cron-parser 6-field form, the
 * leading field is seconds). Conservative low frequencies — these are advisory
 * background passes, not latency-sensitive:
 *   - consolidation: hourly at minute 0 (similarity scan is the heavier pass).
 *   - surfacing: every 15 minutes (keeps overdue/stale briefing sections fresh).
 *   - gc-clients: once daily at 03:10 (deletes 30-day-idle never-used OAuth
 *     clients and authorization codes that expired more than a day ago;
 *     the 30-day threshold makes a daily cadence ample, and the
 *     off-peak hour keeps it clear of the hourly consolidation tick).
 */
export const CONSOLIDATION_CRON = '0 0 * * * *'
export const SURFACING_CRON = '0 */15 * * * *'
export const GC_CLIENTS_CRON = '0 10 3 * * *'
/**
 * Lease-expiry sweep: every 20 minutes, offset off the hour so it never lands on
 * the consolidation tick. Cadence only bounds LATENCY, never correctness — the
 * sweep closes rows already quiet for a 24h lease plus an hour of grace, so a
 * pass arriving twenty minutes late changes nothing about which rows qualify.
 *
 * INVARIANT (issue #184 audit note 9): `CLOSER_BACKOFF_BASE_MS`
 * (packages/schema/src/agent-sessions.ts) assumes this is one SWEEP TICK — a
 * base shorter than the cadence would already have elapsed by the next tick
 * and gate nothing. Widening this pattern without revisiting that constant
 * (and the hardcoded 20-minute literal in
 * packages/db/test/session-closer.test.ts's `closerBackoffDelayMs` suite)
 * silently breaks the "base is one tick" claim documented there.
 */
export const SESSION_SWEEP_CRON = '0 5,25,45 * * * *'

/**
 * The forgetting pass (docs/concepts/forgetting-pass.mdx): daily at 04:30,
 * clear of the hourly consolidation tick and the 03:10 OAuth GC. Daily is
 * enough: a memory is judged only after it changes, and the stale window is 30
 * days.
 */
export const FORGETTING_PASS_CRON = '0 30 4 * * *'

/**
 * Retry policy stamped on every scheduled job via the scheduler template.
 * Without it BullMQ defaults to a single attempt, so a transient DB/Redis blip
 * would silently skip the pass until the next cron tick. 3 attempts with
 * exponential backoff (30s, then 60s) stays well inside even the 15-minute
 * surfacing cadence, so retries never overlap the next tick.
 */
export const JOB_RETRY_OPTS = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 30_000 },
} as const

/** The handles the harness must close on shutdown. */
export interface WorkerHandles {
  queue: Queue
  worker: Worker
}

/**
 * The job name the removed session closer used (issue #673). An older worker
 * may have left such jobs in Redis; they complete as a no-op instead of failing
 * three times as an unknown name.
 */
export const REMOVED_SESSION_CLOSER_JOB = 'session-closer'

/**
 * Dispatch a BullMQ job to its core-backed runner. Unknown names throw (visible
 * failure).
 */
async function process(
  job: Job,
  gateway: Gateway | undefined,
  budget: BudgetEnforcement,
  flags: { forgetting: boolean },
): Promise<unknown> {
  switch (job.name) {
    case CONSOLIDATION_JOB:
      return runConsolidation()
    case SURFACING_JOB:
      return runSurfacing()
    case GC_CLIENTS_JOB:
      return runGcClients()
    case SESSION_SWEEP_JOB:
      return runSessionSweep()
    case REMOVED_SESSION_CLOSER_JOB:
      return closerRemoved(job.name)
    case FORGETTING_PASS_JOB:
      if (!flags.forgetting) return forgettingDisabled(job.name)
      return runForgettingPassJob(gateway, budget)
    default:
      throw new Error(`worker: unknown job name ${job.name}`)
  }
}

/** A residual forgetting job after the flag was turned off: a completed no-op. */
function forgettingDisabled(jobName: string): { skipped: 'forgetting-disabled' } {
  log().info({ jobName }, 'worker: forgetting pass disabled; skipping residual job')
  return { skipped: 'forgetting-disabled' }
}

/**
 * A residual closer job an older worker enqueued before the closer was removed.
 * Reported as a completed no-op rather than a failure: a failure would retry
 * three times and then sit in the failed set, which is noise.
 */
function closerRemoved(jobName: string): { skipped: 'closer-removed' } {
  log().info({ jobName }, 'worker: session closer removed; skipping residual job')
  return { skipped: 'closer-removed' }
}

/**
 * The `error` listener for the Queue and the Worker. Since bullmq 5.81.2 both
 * forward a connection error only when something listens for `error` (5.78.0
 * printed an unhandled one instead), so without this the failures of the
 * blocking connection BullMQ duplicates from ours vanish: that client carries
 * none of src/redis.ts's listeners.
 *
 * The error name plus the queue name only, like src/redis.ts. Never the error
 * object or its message (hard rule 6): an ioredis ReplyError carries the failed
 * command's arguments, and the Worker forwards a JSON.parse failure on stored
 * job data whose message quotes a slice of that payload. `warn`, like
 * src/redis.ts's client errors, because BullMQ reconnects on its own. Cannot
 * throw: a non-Error value is reported by its type.
 */
export function logBullmqError(source: 'queue' | 'worker', err: unknown): void {
  const name = err instanceof Error ? err.name : typeof err
  log().warn({ queue: QUEUE_NAME, err: name }, `worker: bullmq ${source} error`)
}

/**
 * Build the Queue + Worker on the given connection and register both repeatable
 * job schedulers. The connection MUST be the worker's BullMQ-tuned client
 * (maxRetriesPerRequest:null — see src/redis.ts). Idempotent: upsertJobScheduler
 * re-registers the same schedule across deploys without duplicating it.
 */
export async function startQueues(connection: Redis): Promise<WorkerHandles> {
  const queue = new Queue(QUEUE_NAME, { connection })
  queue.on('error', (err) => logBullmqError('queue', err))
  // The forgetting pass is the job that calls a model. Its gateway and budget
  // are resolved ONCE at boot, by the same builder the one-shot jobs use
  // (src/model-deps.ts), so the two worker modes cannot drift apart again.
  const { gateway, budget } = buildModelDeps()
  if (loadSessionCloserConfig().enabled) warnCloserRemoved()
  const forgetting = loadForgettingPassConfig()
  const flags = { forgetting: forgetting.enabled }
  const worker = new Worker(QUEUE_NAME, (job) => process(job, gateway, budget, flags), {
    connection,
  })
  worker.on('error', (err) => logBullmqError('worker', err))

  worker.on('failed', (job, err) => {
    // ids + counts + error name only — never job data / memory content (hard
    // rule 6). `attemptsMade` distinguishes a transient blip that later
    // succeeded from a job that exhausted its retries.
    log().error(
      {
        jobId: job?.id,
        jobName: job?.name,
        attemptsMade: job?.attemptsMade,
        attemptsAllowed: job?.opts.attempts,
        err: err.name,
      },
      'worker: job failed',
    )
  })

  await queue.upsertJobScheduler(
    CONSOLIDATION_JOB,
    { pattern: CONSOLIDATION_CRON },
    {
      name: CONSOLIDATION_JOB,
      opts: JOB_RETRY_OPTS,
    },
  )
  await queue.upsertJobScheduler(
    SURFACING_JOB,
    { pattern: SURFACING_CRON },
    {
      name: SURFACING_JOB,
      opts: JOB_RETRY_OPTS,
    },
  )
  await queue.upsertJobScheduler(
    GC_CLIENTS_JOB,
    { pattern: GC_CLIENTS_CRON },
    {
      name: GC_CLIENTS_JOB,
      opts: JOB_RETRY_OPTS,
    },
  )

  // The lease sweep is always registered: only the sweep closes crashed
  // sessions and clears excerpts stored before the heartbeat stopped writing
  // them.
  await queue.upsertJobScheduler(
    SESSION_SWEEP_JOB,
    { pattern: SESSION_SWEEP_CRON },
    {
      name: SESSION_SWEEP_JOB,
      opts: JOB_RETRY_OPTS,
    },
  )

  // The forgetting pass is default-off and a real kill switch. BullMQ schedulers
  // are durable in Redis, so the flag off removes the scheduler rather than only
  // skipping the upsert, and `process` no-ops a residual job.
  // It walks every tenant in one job on this one-at-a-time queue, so a long pass
  // delays the jobs behind it; 04:30 keeps it clear of the other schedules.
  if (forgetting.enabled) {
    await queue.upsertJobScheduler(
      FORGETTING_PASS_JOB,
      { pattern: FORGETTING_PASS_CRON },
      {
        name: FORGETTING_PASS_JOB,
        opts: JOB_RETRY_OPTS,
      },
    )
  } else {
    await queue.removeJobScheduler(FORGETTING_PASS_JOB)
  }

  log().info(
    {
      queue: QUEUE_NAME,
      forgettingPass: forgetting.enabled,
      gateway: gateway !== undefined,
    },
    'worker: queues started',
  )
  return { queue, worker }
}

/**
 * Graceful shutdown: stop accepting new jobs and wait for in-flight jobs to
 * finalize (worker.close), then close the queue. The shared connection is closed
 * by the caller (src/index.ts) after both, since it backs both handles.
 */
export async function stopQueues(handles: WorkerHandles): Promise<void> {
  await handles.worker.close()
  await handles.queue.close()
  log().info({ queue: QUEUE_NAME }, 'worker: queues stopped')
}
