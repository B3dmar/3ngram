// SPDX-License-Identifier: Apache-2.0
// Session sweep HARNESS tests: no Redis, no database, no network.
//
// The sweep policy itself is covered in packages/core (session-sweep.test.ts).
// What is only testable here is the wiring:
//
//   - the sweep scheduler is registered whatever SESSION_CLOSER_ENABLED says,
//     and the sweep runs with no enqueue port;
//   - the closer was removed (issue #673): the flag only warns, and a closer job
//     an older worker left in Redis completes as a no-op;
//   - the forgetting pass stays default-off and a kill switch.
import { afterEach, describe, expect, it, vi } from 'vitest'

const DATA = {
  userId: '11111111-1111-4111-8111-111111111111',
  sessionRunId: '22222222-2222-4222-8222-222222222222',
  activationEpoch: 3,
}

/** Mount startQueues with bullmq and the job modules stubbed. */
async function bootQueues(closerEnabled: boolean, forgettingEnabled = false) {
  let processor: ((job: { name: string; data?: unknown }) => Promise<unknown>) | undefined
  const added: { name: string; data: unknown }[] = []
  const upsert = vi.fn(async () => ({}))
  const removeScheduler = vi.fn(async () => true)
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }

  vi.doMock('bullmq', () => ({
    Queue: class {
      upsertJobScheduler = upsert
      removeJobScheduler = removeScheduler
      add = vi.fn(async (name: string, data: unknown) => {
        added.push({ name, data })
        return {}
      })
      on = vi.fn()
      close = vi.fn(async () => {})
    },
    Worker: class {
      constructor(_name: string, fn: (job: { name: string; data?: unknown }) => Promise<unknown>) {
        processor = fn
      }
      on = vi.fn()
      close = vi.fn(async () => {})
    },
  }))
  vi.doMock('@3ngram/config', () => ({
    log: () => logger,
    loadLlmGatewayConfig: () => undefined,
    loadJevGatewayConfig: () => undefined,
    loadSessionCloserConfig: () => ({ enabled: closerEnabled }),
    loadForgettingPassConfig: () => ({ enabled: forgettingEnabled }),
    loadBudgetConfig: () => ({ defaultCapUsd: 5, defaultWindowDays: 30 }),
  }))
  // model-deps.ts reads one constant from @3ngram/core. The real package pulls
  // in the db layer, drizzle and pg, and loading that cold on the first boot
  // ran past the 5 s test timeout on CI runners.
  vi.doMock('@3ngram/core', () => ({ SELFHOST_LIMITS: { stub: 'selfhost-limits' } }))

  const sweepRun = vi.fn(async () => ({}))
  const forgettingRun = vi.fn(async () => ({ ran: 'forgetting-pass' }))
  vi.doMock('../src/jobs/forgetting-pass.js', () => ({
    FORGETTING_PASS_JOB: 'forgetting-pass',
    runForgettingPassJob: forgettingRun,
  }))
  // The three pre-existing jobs are stubbed too: dispatching them for real would
  // reach @3ngram/core and then a database, and this suite has neither.
  vi.doMock('../src/jobs/consolidation.js', () => ({
    CONSOLIDATION_JOB: 'consolidation',
    runConsolidation: vi.fn(async () => ({ ran: 'consolidation' })),
  }))
  vi.doMock('../src/jobs/surfacing.js', () => ({
    SURFACING_JOB: 'surfacing',
    runSurfacing: vi.fn(async () => ({ ran: 'surfacing' })),
  }))
  vi.doMock('../src/jobs/gc-clients.js', () => ({
    GC_CLIENTS_JOB: 'gc-clients',
    runGcClients: vi.fn(async () => ({ ran: 'gc-clients' })),
  }))
  vi.doMock('../src/jobs/session-sweep.js', () => ({
    SESSION_SWEEP_JOB: 'session-sweep',
    runSessionSweep: sweepRun,
  }))

  const { startQueues } = await import('../src/queues.js')
  const handles = await startQueues({} as never)
  return {
    handles,
    processor,
    added,
    upsert,
    removeScheduler,
    sweepRun,
    forgettingRun,
    logger,
  }
}

function unmountQueues(): void {
  vi.doUnmock('bullmq')
  vi.doUnmock('@3ngram/config')
  vi.doUnmock('@3ngram/core')
  vi.doUnmock('../src/jobs/consolidation.js')
  vi.doUnmock('../src/jobs/surfacing.js')
  vi.doUnmock('../src/jobs/gc-clients.js')
  vi.doUnmock('../src/jobs/session-sweep.js')
  vi.doUnmock('../src/jobs/forgetting-pass.js')
  vi.resetModules()
}

// Unmount even when an expectation fails. Without this a single failure leaves
// the module registry mocked, and every later boot silently reuses the CACHED
// queues module — which turns one red test into a cascade that hides its cause.
afterEach(unmountQueues)

describe('queue wiring — the session sweep', () => {
  it.each([false, true])(
    'registers the sweep scheduler with the shared retry policy (closer flag %s)',
    async (closerFlag) => {
      // The sweep closes crashed sessions; the closer
      // flag no longer has any say in it.
      const { upsert, removeScheduler } = await bootQueues(closerFlag)
      expect(upsert).toHaveBeenCalledTimes(4)
      const sweep = upsert.mock.calls.find(([name]) => name === 'session-sweep')
      expect(sweep).toBeDefined()
      // Without attempts, a transient DB blip silently skips the pass until the
      // next tick — the same reason the other three carry it.
      expect(
        (sweep?.[2] as { opts: { attempts: number } } | undefined)?.opts.attempts,
      ).toBeGreaterThan(1)
      expect(removeScheduler).not.toHaveBeenCalledWith('session-sweep')
      unmountQueues()
    },
  )

  it('runs the sweep with no enqueue port and adds no job', async () => {
    const { processor, sweepRun, added } = await bootQueues(true)
    await processor?.({ name: 'session-sweep' })
    expect(sweepRun).toHaveBeenCalledOnce()
    expect(sweepRun.mock.calls[0]).toEqual([])
    expect(added).toHaveLength(0)
    unmountQueues()
  })

  it('still runs the three unrelated maintenance jobs', async () => {
    const { processor } = await bootQueues(false)
    for (const name of ['consolidation', 'surfacing', 'gc-clients']) {
      await expect(processor?.({ name })).resolves.toEqual({ ran: name })
    }
    unmountQueues()
  })
})

describe('the session closer was removed (issue #673)', () => {
  const removals = (logger: { warn: ReturnType<typeof vi.fn> }) =>
    logger.warn.mock.calls.filter(([, msg]) => /no effect/.test(String(msg)))

  it('warns once at boot that SESSION_CLOSER_ENABLED has no effect while it is on', async () => {
    const { logger } = await bootQueues(true)
    expect(removals(logger)).toEqual([[{ flag: 'SESSION_CLOSER_ENABLED' }, expect.any(String)]])
    unmountQueues()
  })

  it('says nothing while the flag is off', async () => {
    const { logger } = await bootQueues(false)
    expect(removals(logger)).toEqual([])
    unmountQueues()
  })

  it.each([false, true])(
    'completes a residual closer job as a no-op (closer flag %s)',
    async (closerFlag) => {
      // An older worker may have left closer jobs in Redis. A completed no-op,
      // not a failure: an unknown name would retry three times and then sit in
      // the failed set.
      const { processor, added } = await bootQueues(closerFlag)
      await expect(processor?.({ name: 'session-closer', data: DATA })).resolves.toEqual({
        skipped: 'closer-removed',
      })
      expect(added).toHaveLength(0)
      unmountQueues()
    },
  )

  it('still fails a genuinely unknown job name loudly', async () => {
    const { processor } = await bootQueues(false)
    await expect(processor?.({ name: 'no-such-job' })).rejects.toThrow(/unknown job name/)
    unmountQueues()
  })
})

describe('the forgetting pass is default-off and a kill switch', () => {
  it('neither schedules nor runs it while the flag is off, and removes a stored scheduler', async () => {
    const { upsert, removeScheduler, processor, forgettingRun } = await bootQueues(true, false)
    expect(upsert.mock.calls.map(([name]) => name)).not.toContain('forgetting-pass')
    expect(removeScheduler).toHaveBeenCalledWith('forgetting-pass')
    const result = await processor?.({ name: 'forgetting-pass' })
    expect(forgettingRun).not.toHaveBeenCalled()
    expect(result).toEqual({ skipped: 'forgetting-disabled' })
    unmountQueues()
  })

  it('schedules it daily at 04:30 with the shared retry policy when the flag is on', async () => {
    const { upsert, removeScheduler } = await bootQueues(false, true)
    const forgetting = upsert.mock.calls.find(([name]) => name === 'forgetting-pass')
    expect(forgetting?.[1]).toEqual({ pattern: '0 30 4 * * *' })
    expect(
      (forgetting?.[2] as { opts: { attempts: number } } | undefined)?.opts.attempts,
    ).toBeGreaterThan(1)
    expect(removeScheduler).not.toHaveBeenCalledWith('forgetting-pass')
    unmountQueues()
  })

  it('routes the job to its runner with the boot gateway and budget', async () => {
    const { processor, forgettingRun } = await bootQueues(false, true)
    await expect(processor?.({ name: 'forgetting-pass' })).resolves.toEqual({
      ran: 'forgetting-pass',
    })
    expect(forgettingRun).toHaveBeenCalledOnce()
    // No LLM configured in this harness: the runner receives no gateway and
    // reports `no-gateway` itself.
    expect(forgettingRun.mock.calls[0]?.[0]).toBeUndefined()
    unmountQueues()
  })

  it('is independent of the closer flag', async () => {
    const { upsert, removeScheduler } = await bootQueues(true, false)
    expect(upsert.mock.calls.map(([name]) => name)).toContain('session-sweep')
    expect(removeScheduler).not.toHaveBeenCalledWith('session-sweep')
    expect(removeScheduler).toHaveBeenCalledWith('forgetting-pass')
    unmountQueues()
  })
})
