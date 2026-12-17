// SPDX-License-Identifier: Apache-2.0
// The lease-expiry sweep and the closer's claim/finish statements against a real
// DB with the runtime role and real RLS (docs/concepts/session-continuity.mdx
// layer 5). What the unit suites cannot reach:
//
//   - the CROSS-TENANT discipline: the sweep is per-tenant under withTenant, so
//     one tenant's pass must never see, close or claim another's row;
//   - the epoch fence and the attempt CAS evaluated by Postgres, including
//     `IS NOT DISTINCT FROM` against a real NULL;
//   - that a swept `closed_at` really does read back as an IMPLICIT close and so
//     stays resurrectable — the property the whole grace exists for;
//   - the runtime grants: close and triage are UPDATEs, because the role has no
//     DELETE on agent_sessions.
//
// Concurrency is provoked with the deterministic two-promise barrier the
// lifecycle suite uses, never with sleeps (hard rule 4 forbids flake).

import { readFile } from 'node:fs/promises'
import { SESSION_LEASE_MS, SESSION_SWEEP_GRACE_MS } from '@3ngram/schema'
import { and, eq, isNull, lt } from 'drizzle-orm'
import { QueryBuilder } from 'drizzle-orm/pg-core'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { eraseAccountData } from '../../src/account-delete.js'
import { withTenant } from '../../src/client.js'
import {
  createCommitment,
  SessionEpochFencedError,
  transitionCommitment,
} from '../../src/commitments.js'
import { agentSessions } from '../../src/schema/agent-sessions.js'
import {
  claimSessionTriage,
  closerBackoffDelayMs,
  closerCandidatePredicate,
  expireStaleExcerpts,
  finishSessionTriage,
  listCloserCandidates,
  readCloserSession,
  recordCloserFailure,
  sweepExpiredLeases,
  sweepFloor,
} from '../../src/session-closer.js'
import { isExplicitClose } from '../../src/session-lease.js'
import { closeSession, heartbeatSession, openSession } from '../../src/session-lifecycle.js'
import { resolveSessionProvenance } from '../../src/session-provenance.js'
import { closePools, ownerPool, resetDomainTables, seedUser } from './helpers.js'

const NOW = new Date('2026-08-23T12:00:00.000Z')
/** Quiet long enough for the sweep: one lease plus the grace, plus a minute. */
const SWEEPABLE = new Date(NOW.getTime() - SESSION_LEASE_MS - SESSION_SWEEP_GRACE_MS - 60_000)
/** Lease expired, but still inside the grace — the overnight-idle case. */
const IN_GRACE = new Date(NOW.getTime() - SESSION_LEASE_MS - 60_000)

let uid: string
let other: string

const open = (userId: string, sessionId: string, openedAt = NOW) =>
  withTenant(userId, (tx) =>
    openSession(
      tx,
      userId,
      { agent: 'claude-code', sessionId, source: 'startup', selector: { kind: 'all' } },
      openedAt,
    ),
  )

const sweep = (userId: string, now = NOW, limit = 100) =>
  withTenant(userId, (tx) => sweepExpiredLeases(tx, userId, now, limit))

const candidates = (userId: string, limit = 100, now = NOW) =>
  withTenant(userId, (tx) => listCloserCandidates(tx, userId, now, limit))

const readCloser = (userId: string, runId: string) =>
  withTenant(userId, (tx) => readCloserSession(tx, userId, runId))

/** Force `last_seen_at` (and optionally the excerpt/status) via the owner pool. */
async function setRow(id: string, patch: Record<string, unknown>): Promise<void> {
  const keys = Object.keys(patch)
  const assignments = keys.map((key, index) => `${key} = $${index + 2}`).join(', ')
  await ownerPool.query(`UPDATE agent_sessions SET ${assignments} WHERE id = $1`, [
    id,
    ...keys.map((key) => patch[key]),
  ])
}

async function rawRow(id: string): Promise<Record<string, unknown>> {
  const result = await ownerPool.query('SELECT * FROM agent_sessions WHERE id = $1', [id])
  return result.rows[0] as Record<string, unknown>
}

/**
 * Poll a condition instead of sleeping for a fixed duration (hard rule 4: no
 * flake, no timing hacks). Used to PROVE a genuine row-lock wait is under way
 * — via `pg_locks` — rather than assuming an interleaving from promise
 * ordering alone. Same pattern as auth-email-verification.int.test.ts.
 */
async function waitFor(pred: () => Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await pred()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error('waitFor: condition not met before timeout')
}

/**
 * A live commitment-type memory for this tenant, so a `commitments` row and a
 * `memory_events` row can hang off something real (both carry composite FKs).
 * Inserted with the owner pool: this is fixture setup, not a path under test.
 */
async function seedCommitmentMemory(userId: string): Promise<string> {
  // `content_hash` is NOT NULL with no default (it backs the duplicate guard), so
  // the fixture supplies one. Made unique per row: two fixtures in one test would
  // otherwise collide on the tenant's duplicate index.
  const result = await ownerPool.query(
    `INSERT INTO memories (user_id, content, memory_type, topic, scope, content_hash)
     VALUES ($1, 'fixture commitment', 'commitment', 'fixture', 'work', md5(random()::text))
     RETURNING id`,
    [userId],
  )
  return (result.rows[0] as { id: string }).id
}

beforeEach(async () => {
  await resetDomainTables()
  uid = await seedUser(`closer-${Date.now()}@example.test`)
  other = await seedUser(`closer-other-${Date.now()}@example.test`)
})

afterAll(closePools)

describe('sweepExpiredLeases', () => {
  it('closes a row quiet past lease + grace, and the close reads as IMPLICIT', async () => {
    const opened = await open(uid, 'conv-stale')
    await setRow(opened.row.id, { last_seen_at: SWEEPABLE })

    const swept = await sweep(uid)

    expect(swept).toEqual([{ sessionRunId: opened.row.id, activationEpoch: 1 }])
    const row = await rawRow(opened.row.id)
    expect(row.closed_at).not.toBeNull()
    // THE invariant: outside the `closed_at <= last_seen_at + lease` window, so
    // the row is still resurrectable by a later heartbeat or resume.
    expect(isExplicitClose(row.closed_at as Date, row.last_seen_at as Date)).toBe(false)
  })

  it('leaves a lease-expired row alone while it is still inside the grace', async () => {
    const opened = await open(uid, 'conv-grace')
    await setRow(opened.row.id, { last_seen_at: IN_GRACE })

    expect(await sweep(uid)).toEqual([])
    expect((await rawRow(opened.row.id)).closed_at).toBeNull()
  })

  it('leaves a live row alone', async () => {
    const opened = await open(uid, 'conv-live')
    expect(await sweep(uid)).toEqual([])
    expect((await rawRow(opened.row.id)).closed_at).toBeNull()
  })

  it('never re-stamps a row an explicit SessionEnd already closed', async () => {
    const opened = await open(uid, 'conv-explicit')
    await withTenant(uid, (tx) =>
      closeSession(tx, uid, { agent: 'claude-code', sessionId: 'conv-explicit' }, NOW),
    )
    const closedAt = (await rawRow(opened.row.id)).closed_at as Date
    // Age it past the sweep floor. `closed_at IS NULL` must still exclude it —
    // a re-stamp would move it outside the explicit window and make a
    // deliberately-ended session resurrectable again, forever.
    await setRow(opened.row.id, { last_seen_at: SWEEPABLE })

    expect(await sweep(uid)).toEqual([])
    expect((await rawRow(opened.row.id)).closed_at).toEqual(closedAt)
  })

  it('is bounded by the batch limit', async () => {
    for (const id of ['a', 'b', 'c']) {
      const opened = await open(uid, `conv-${id}`)
      await setRow(opened.row.id, { last_seen_at: SWEEPABLE })
    }
    expect(await sweep(uid, NOW, 2)).toHaveLength(2)
    // The remainder is picked up next pass, not dropped.
    expect(await sweep(uid, NOW, 2)).toHaveLength(1)
  })

  it('never crosses a tenant boundary', async () => {
    const mine = await open(uid, 'conv-mine')
    const theirs = await open(other, 'conv-theirs')
    await setRow(mine.row.id, { last_seen_at: SWEEPABLE })
    await setRow(theirs.row.id, { last_seen_at: SWEEPABLE })

    const swept = await sweep(uid)

    expect(swept.map((row) => row.sessionRunId)).toEqual([mine.row.id])
    expect((await rawRow(theirs.row.id)).closed_at).toBeNull()
  })

  it('a swept row still RESURRECTS on a later heartbeat', async () => {
    // The point of classifying the close as implicit. The user comes back after
    // the sweeper ran; the row reopens and the epoch advances, which fences any
    // closer claim taken at the old epoch.
    const opened = await open(uid, 'conv-back')
    await setRow(opened.row.id, { last_seen_at: SWEEPABLE })
    await sweep(uid)

    const beat = await withTenant(uid, (tx) =>
      heartbeatSession(tx, uid, { agent: 'claude-code', sessionId: 'conv-back' }, NOW),
    )

    expect(beat.resurrected).toBe(true)
    expect(beat.row.activationEpoch).toBe(2)
    expect((await rawRow(opened.row.id)).closed_at).toBeNull()
  })
})

describe('listCloserCandidates', () => {
  it('returns a swept row and an explicitly closed one, but never a live row', async () => {
    const swept = await open(uid, 'conv-swept')
    await setRow(swept.row.id, { last_seen_at: SWEEPABLE })
    await sweep(uid)

    const explicit = await open(uid, 'conv-ended')
    await withTenant(uid, (tx) =>
      closeSession(tx, uid, { agent: 'claude-code', sessionId: 'conv-ended' }, NOW),
    )

    await open(uid, 'conv-open')

    const ids = (await candidates(uid)).map((row) => row.sessionRunId).sort()
    expect(ids).toEqual([swept.row.id, explicit.row.id].sort())
  })

  it('excludes a terminal overflowed run and an already-completed one', async () => {
    for (const [sessionId, status] of [
      ['conv-overflowed', 'overflowed'],
      ['conv-completed', 'completed'],
      ['conv-expired', 'expired'],
    ] as const) {
      const opened = await open(uid, sessionId)
      await setRow(opened.row.id, { closed_at: NOW, triage_status: status })
    }

    const rows = await candidates(uid)
    expect(rows).toHaveLength(1)
    const only = await readCloser(uid, rows[0]?.sessionRunId as string)
    expect(only?.triageStatus).toBe('expired')
  })

  it('never crosses a tenant boundary', async () => {
    const theirs = await open(other, 'conv-theirs')
    await setRow(theirs.row.id, { closed_at: NOW })
    expect(await candidates(uid)).toEqual([])
  })
})

/**
 * THE BACKOFF GATE (issue #184): a row whose `closer_next_attempt_at` is still
 * in the future must not be returned, however eligible it otherwise is — and
 * the gate must clear on its own once that time passes, with no other write
 * needed. This is the WHERE-clause leg `closerCandidatePredicate` adds; the
 * cost-model suite below proves it does not need — and cannot use — the
 * partial index.
 */
describe('listCloserCandidates — the backoff gate', () => {
  it('excludes a row whose backoff window has not elapsed', async () => {
    const opened = await open(uid, 'conv-backoff-future')
    await setRow(opened.row.id, {
      closed_at: NOW,
      closer_next_attempt_at: new Date(NOW.getTime() + 60_000),
    })
    expect(await candidates(uid)).toEqual([])
  })

  it('re-admits the row the instant `now` reaches its next_attempt_at', async () => {
    const opened = await open(uid, 'conv-backoff-elapsed')
    const nextAttemptAt = new Date(NOW.getTime() + 60_000)
    await setRow(opened.row.id, { closed_at: NOW, closer_next_attempt_at: nextAttemptAt })

    expect(await candidates(uid, 100, nextAttemptAt)).toEqual([
      { sessionRunId: opened.row.id, activationEpoch: 1 },
    ])
  })

  it('a NULL next_attempt_at gates nothing — the common, never-failed case', async () => {
    const opened = await open(uid, 'conv-backoff-null')
    await setRow(opened.row.id, { closed_at: NOW })
    expect((await candidates(uid)).map((row) => row.sessionRunId)).toContain(opened.row.id)
  })

  it('ALSO gates the completed+needs_look leg — the same conjunct, undeclared until now (issue #184 audit F6)', async () => {
    // A `completed` row only reaches the index at all via `needs_look` (0034);
    // this proves the backoff conjunct applies to that leg exactly as it does
    // to the unconditionally-eligible statuses, not just to idle/pending/expired.
    const opened = await open(uid, 'conv-backoff-completed-needs-look')
    const memoryId = await seedCommitmentMemory(uid)
    await ownerPool.query(
      `INSERT INTO memory_events (user_id, memory_id, event_kind, actor_kind, payload)
       VALUES ($1, $2, 'create', 'user_mcp', jsonb_build_object('sessionRunId', $3::text))`,
      [uid, memoryId, opened.row.id],
    )
    const nextAttemptAt = new Date(NOW.getTime() + 60_000)
    await setRow(opened.row.id, {
      closed_at: NOW,
      triage_status: 'completed',
      needs_look: true,
      closer_next_attempt_at: nextAttemptAt,
    })

    // Backed off: excluded despite genuinely holding untriaged signal.
    expect((await candidates(uid)).map((row) => row.sessionRunId)).not.toContain(opened.row.id)
    // Self-healing once the window elapses — the untriaged event is not lost.
    expect((await candidates(uid, 100, nextAttemptAt)).map((row) => row.sessionRunId)).toContain(
      opened.row.id,
    )
  })
})

describe('recordCloserFailure', () => {
  const recordFailure = (sessionRunId: string, activationEpoch = 1, now = NOW) =>
    withTenant(uid, (tx) => recordCloserFailure(tx, uid, { sessionRunId, activationEpoch, now }))

  it('stamps the count and the gate from the ROW, not a caller-supplied value', async () => {
    const opened = await open(uid, 'conv-fail-stamp')
    await setRow(opened.row.id, { closed_at: NOW })

    await recordFailure(opened.row.id)

    const row = await rawRow(opened.row.id)
    expect(row.closer_failure_count).toBe(1)
    expect(row.closer_next_attempt_at).toEqual(new Date(NOW.getTime() + closerBackoffDelayMs(1)))
    // And the gate it just set really does exclude the row.
    expect(await candidates(uid)).toEqual([])
  })

  it('matches closerBackoffDelayMs bit-for-bit across five consecutive failures', async () => {
    // The SQL formula is a SEPARATE spelling of the same curve
    // `closerBackoffDelayMs` documents (issue #184) — empirically checked
    // against it here rather than assumed, exactly because a wrong exponent
    // or a missing cap is a silent-forever-churn bug no behavioural test over
    // a live scan would catch.
    const opened = await open(uid, 'conv-fail-curve')
    await setRow(opened.row.id, { closed_at: NOW })

    for (let n = 1; n <= 5; n++) {
      await recordFailure(opened.row.id)
      const row = await rawRow(opened.row.id)
      expect(row.closer_failure_count, `failure ${n}`).toBe(n)
      expect(row.closer_next_attempt_at, `failure ${n}`).toEqual(
        new Date(NOW.getTime() + closerBackoffDelayMs(n)),
      )
    }
  })

  it('derives the stamp from the CURRENT count, not one a caller read earlier (Codex review of PR #196, comment 3843607494)', async () => {
    // The interleaving the fix closes: a pass observes closer_failure_count=5
    // at the START of its (LLM-round-trip-length) run. Before it fails and
    // reaches this call, an interactive `completeSessionTriage` legitimately
    // resets the row to 0 — a durable write-back with NO epoch bump, so the
    // epoch fence alone does not protect against it. The OLD shape took the
    // post-increment count as an INPUT (computed from that stale 5), and would
    // have stamped 6, overwriting the reset with a near-4-hour gate on a row
    // that had just been legitimately re-armed. The fix has NO count input at
    // all: it reads the row's value AT THIS STATEMENT, so the reset — however
    // it lands relative to a caller's earlier read — is exactly what gets
    // incremented.
    const opened = await open(uid, 'conv-fail-race')
    await setRow(opened.row.id, { closed_at: NOW, closer_failure_count: 5 })

    // Simulate the race: the reset commits before this call, same as it would
    // if `completeSessionTriage` won the interleaving.
    await setRow(opened.row.id, { closer_failure_count: 0, closer_next_attempt_at: null })

    await recordFailure(opened.row.id)

    const row = await rawRow(opened.row.id)
    // ONE, not six — the whole point of the fix.
    expect(row.closer_failure_count).toBe(1)
    expect(row.closer_next_attempt_at).toEqual(new Date(NOW.getTime() + closerBackoffDelayMs(1)))
  })

  it('is a no-op at a stale epoch — a resurrection wins either ordering', async () => {
    const opened = await open(uid, 'conv-fail-fenced')
    await setRow(opened.row.id, { closed_at: NOW })

    await recordFailure(opened.row.id, 99) // stale — the row is still at epoch 1

    const row = await rawRow(opened.row.id)
    expect(row.closer_failure_count).toBe(0)
    expect(row.closer_next_attempt_at).toBeNull()
  })

  it('never crosses a tenant boundary', async () => {
    const theirs = await open(other, 'conv-fail-theirs')
    await setRow(theirs.row.id, { closed_at: NOW })

    await recordFailure(theirs.row.id)

    expect((await rawRow(theirs.row.id)).closer_failure_count).toBe(0)
  })
})

describe('claimSessionTriage', () => {
  let runId: string

  beforeEach(async () => {
    const opened = await open(uid, 'conv-claim')
    runId = opened.row.id
    await setRow(runId, { last_seen_at: SWEEPABLE })
    await sweep(uid)
  })

  it('claims from a NULL attempt id (IS NOT DISTINCT FROM, not `= NULL`)', async () => {
    const claimed = await withTenant(uid, (tx) =>
      claimSessionTriage(tx, uid, {
        sessionRunId: runId,
        activationEpoch: 1,
        observedAttemptId: null,
        attemptId: '99999999-9999-4999-8999-999999999991',
      }),
    )
    expect(claimed).toBe(true)
    expect((await rawRow(runId)).triage_attempt_id).toBe('99999999-9999-4999-8999-999999999991')
  })

  it('refuses a SECOND claim that observed the same NULL — one winner', async () => {
    const first = await withTenant(uid, (tx) =>
      claimSessionTriage(tx, uid, {
        sessionRunId: runId,
        activationEpoch: 1,
        observedAttemptId: null,
        attemptId: '99999999-9999-4999-8999-999999999991',
      }),
    )
    const second = await withTenant(uid, (tx) =>
      claimSessionTriage(tx, uid, {
        sessionRunId: runId,
        activationEpoch: 1,
        observedAttemptId: null,
        attemptId: '99999999-9999-4999-8999-999999999992',
      }),
    )

    expect(first).toBe(true)
    expect(second).toBe(false)
    expect((await rawRow(runId)).triage_attempt_id).toBe('99999999-9999-4999-8999-999999999991')
  })

  it('refuses a claim at a stale epoch', async () => {
    await withTenant(uid, (tx) =>
      heartbeatSession(tx, uid, { agent: 'claude-code', sessionId: 'conv-claim' }, NOW),
    )
    const claimed = await withTenant(uid, (tx) =>
      claimSessionTriage(tx, uid, {
        sessionRunId: runId,
        activationEpoch: 1,
        observedAttemptId: null,
        attemptId: '99999999-9999-4999-8999-999999999991',
      }),
    )
    expect(claimed).toBe(false)
  })

  it('refuses another tenant a claim on this row', async () => {
    const claimed = await withTenant(other, (tx) =>
      claimSessionTriage(tx, other, {
        sessionRunId: runId,
        activationEpoch: 1,
        observedAttemptId: null,
        attemptId: '99999999-9999-4999-8999-999999999993',
      }),
    )
    expect(claimed).toBe(false)
  })

  it('RETIRES an abandoned handshake: pending -> expired, in the same statement', async () => {
    // `triage_attempt_id` has two writers, and the Stop handshake's fence is
    // `(triage_status = 'pending', triage_attempt_id)`. Swapping the token while
    // leaving the status `pending` publishes a closer-owned claim into the
    // interactive vocabulary — a resurrection preserves both columns, and the
    // hook's next `begin` would hand that token back as if it were its own.
    // A closed row still `pending` is an attempt whose session ended before
    // complete, so `expired` — this page's word for exactly that — is the truth.
    await setRow(runId, { triage_status: 'pending', triage_attempt_id: null })

    const claimed = await withTenant(uid, (tx) =>
      claimSessionTriage(tx, uid, {
        sessionRunId: runId,
        activationEpoch: 1,
        observedAttemptId: null,
        attemptId: '99999999-9999-4999-8999-999999999994',
      }),
    )

    expect(claimed).toBe(true)
    const row = await rawRow(runId)
    expect(row.triage_status).toBe('expired')
    expect(row.triage_attempt_id).toBe('99999999-9999-4999-8999-999999999994')
  })

  it('leaves every OTHER eligible status alone — the CASE has one arm', async () => {
    // idle/expired/completed carry no interactive attempt, so there is nothing
    // to retire and rewriting them would lose the closer's own re-entry signal.
    for (const status of ['idle', 'expired', 'completed'] as const) {
      await setRow(runId, { triage_status: status, triage_attempt_id: null })
      const claimed = await withTenant(uid, (tx) =>
        claimSessionTriage(tx, uid, {
          sessionRunId: runId,
          activationEpoch: 1,
          observedAttemptId: null,
          attemptId: '99999999-9999-4999-8999-999999999995',
        }),
      )
      expect(claimed, status).toBe(true)
      expect((await rawRow(runId)).triage_status, status).toBe(status)
    }
  })

  it('refuses to claim a LIVE row, so the retirement can never hit a real attempt', async () => {
    // `closeSessionRun` already refuses a live run and any closed -> live
    // transition bumps the epoch, so this is belt to those braces — but the
    // pending -> expired flip DEPENDS on "the closer only claims closed rows",
    // and an invariant a status transition rests on belongs in the statement
    // that performs it.
    await setRow(runId, { closed_at: null, triage_status: 'pending', triage_attempt_id: null })

    const claimed = await withTenant(uid, (tx) =>
      claimSessionTriage(tx, uid, {
        sessionRunId: runId,
        activationEpoch: 1,
        observedAttemptId: null,
        attemptId: '99999999-9999-4999-8999-999999999996',
      }),
    )

    expect(claimed).toBe(false)
    const row = await rawRow(runId)
    expect(row.triage_status).toBe('pending')
    expect(row.triage_attempt_id).toBeNull()
  })

  it('serializes two concurrent claims deterministically, without sleeping', async () => {
    // A holds its transaction open after claiming; B's UPDATE blocks on the row
    // lock until A commits, then re-evaluates the CAS against the committed
    // value and finds it no longer NULL. No timing assumptions.
    let claimed: () => void = () => undefined
    let release: () => void = () => undefined
    const aClaimed = new Promise<void>((resolve) => {
      claimed = resolve
    })
    const aHeld = new Promise<void>((resolve) => {
      release = resolve
    })

    let aWon = false
    const txA = withTenant(uid, async (tx) => {
      aWon = await claimSessionTriage(tx, uid, {
        sessionRunId: runId,
        activationEpoch: 1,
        observedAttemptId: null,
        attemptId: '99999999-9999-4999-8999-99999999900a',
      })
      claimed()
      await aHeld
    })
    await aClaimed

    const txB = withTenant(uid, (tx) =>
      claimSessionTriage(tx, uid, {
        sessionRunId: runId,
        activationEpoch: 1,
        observedAttemptId: null,
        attemptId: '99999999-9999-4999-8999-99999999900b',
      }),
    )
    release()

    expect(await txB).toBe(false)
    await txA
    expect(aWon).toBe(true)
  })
})

describe('finishSessionTriage', () => {
  let runId: string
  const ATTEMPT = '88888888-8888-4888-8888-888888888888'

  beforeEach(async () => {
    const opened = await open(uid, 'conv-finish')
    runId = opened.row.id
    await setRow(runId, { last_seen_at: SWEEPABLE, last_message_excerpt: 'the final message' })
    await sweep(uid)
    await withTenant(uid, (tx) =>
      claimSessionTriage(tx, uid, {
        sessionRunId: runId,
        activationEpoch: 1,
        observedAttemptId: null,
        attemptId: ATTEMPT,
      }),
    )
  })

  it('stamps the watermark and clears the excerpt under the fence', async () => {
    const ok = await withTenant(uid, (tx) =>
      finishSessionTriage(tx, uid, {
        sessionRunId: runId,
        activationEpoch: 1,
        attemptId: ATTEMPT,
        triageStatus: 'completed',
        visibleEventIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
        clearExcerpt: true,
      }),
    )

    expect(ok).toBe(true)
    const row = await rawRow(runId)
    expect(row.triage_status).toBe('completed')
    expect(row.last_triaged_event_ids).toEqual(['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'])
    // Durable consumption — the ONLY path allowed to clear it.
    expect(row.last_message_excerpt).toBeNull()
  })

  it('RESETS a prior backoff — reaching a durable write-back is what "succeeded" means (issue #184)', async () => {
    await setRow(runId, {
      closer_failure_count: 3,
      closer_next_attempt_at: new Date(NOW.getTime() + 60_000),
    })

    const ok = await withTenant(uid, (tx) =>
      finishSessionTriage(tx, uid, {
        sessionRunId: runId,
        activationEpoch: 1,
        attemptId: ATTEMPT,
        triageStatus: 'completed',
        visibleEventIds: [],
        clearExcerpt: true,
      }),
    )

    expect(ok).toBe(true)
    const row = await rawRow(runId)
    expect(row.closer_failure_count).toBe(0)
    expect(row.closer_next_attempt_at).toBeNull()
  })

  it('is a no-op when the epoch moved mid-pass (resurrection)', async () => {
    await withTenant(uid, (tx) =>
      heartbeatSession(tx, uid, { agent: 'claude-code', sessionId: 'conv-finish' }, NOW),
    )

    const ok = await withTenant(uid, (tx) =>
      finishSessionTriage(tx, uid, {
        sessionRunId: runId,
        activationEpoch: 1,
        attemptId: ATTEMPT,
        triageStatus: 'completed',
        visibleEventIds: [],
        clearExcerpt: true,
      }),
    )

    expect(ok).toBe(false)
    const row = await rawRow(runId)
    expect(row.triage_status).toBe('idle')
    // The excerpt survives: the attempt never durably consumed it.
    expect(row.last_message_excerpt).toBe('the final message')
  })

  it('is a no-op when another attempt stole the claim', async () => {
    await setRow(runId, { triage_attempt_id: '77777777-7777-4777-8777-777777777777' })

    const ok = await withTenant(uid, (tx) =>
      finishSessionTriage(tx, uid, {
        sessionRunId: runId,
        activationEpoch: 1,
        attemptId: ATTEMPT,
        triageStatus: 'completed',
        visibleEventIds: [],
        clearExcerpt: true,
      }),
    )
    expect(ok).toBe(false)
  })

  it('leaves the excerpt on an overflowed run for the TTL sweep', async () => {
    await withTenant(uid, (tx) =>
      finishSessionTriage(tx, uid, {
        sessionRunId: runId,
        activationEpoch: 1,
        attemptId: ATTEMPT,
        triageStatus: 'overflowed',
        visibleEventIds: [],
        clearExcerpt: false,
      }),
    )
    const row = await rawRow(runId)
    expect(row.triage_status).toBe('overflowed')
    expect(row.last_message_excerpt).toBe('the final message')
  })
})

describe('expireStaleExcerpts', () => {
  const expire = (userId: string, limit = 100) =>
    withTenant(userId, (tx) => expireStaleExcerpts(tx, userId, NOW, limit))

  it('clears excerpts on EVERY closed row past the TTL, whatever its status', async () => {
    // Scoping this to completed/overflowed leaves a hole with no bottom: a
    // closed, still-eligible row is only consumed if a closer actually runs, and
    // it may never run (flag off, gateway unconfigured). Those excerpts would be
    // retained forever, which is the one thing the retention rule exists to stop.
    const ids: string[] = []
    for (const [sessionId, status] of [
      ['conv-done', 'completed'],
      ['conv-over', 'overflowed'],
      ['conv-idle', 'idle'],
      ['conv-pending', 'pending'],
      ['conv-expired', 'expired'],
    ] as const) {
      const opened = await open(uid, sessionId)
      ids.push(opened.row.id)
      await setRow(opened.row.id, {
        closed_at: NOW,
        triage_status: status,
        last_seen_at: SWEEPABLE,
        last_message_excerpt: 'leftover',
      })
    }

    expect(await expire(uid)).toBe(5)
    for (const id of ids) expect((await rawRow(id)).last_message_excerpt).toBeNull()
  })

  it('NEVER clears an OPEN row — its excerpt is current turn state', async () => {
    const opened = await open(uid, 'conv-live')
    await setRow(opened.row.id, {
      last_seen_at: SWEEPABLE,
      last_message_excerpt: 'this turn',
    })

    expect(await expire(uid)).toBe(0)
    expect((await rawRow(opened.row.id)).last_message_excerpt).toBe('this turn')
  })

  it('leaves a closed row that is still INSIDE the TTL alone', async () => {
    const opened = await open(uid, 'conv-recent')
    await setRow(opened.row.id, {
      closed_at: NOW,
      triage_status: 'idle',
      last_message_excerpt: 'still fresh',
    })

    expect(await expire(uid)).toBe(0)
    expect((await rawRow(opened.row.id)).last_message_excerpt).toBe('still fresh')
  })

  it('is bounded by the batch limit', async () => {
    for (const id of ['x', 'y', 'z']) {
      const opened = await open(uid, `conv-ttl-${id}`)
      await setRow(opened.row.id, {
        closed_at: NOW,
        triage_status: 'completed',
        last_seen_at: SWEEPABLE,
        last_message_excerpt: 'leftover',
      })
    }

    expect(await expire(uid, 2)).toBe(2)
    expect(await expire(uid, 2)).toBe(1)
  })

  it('never crosses a tenant boundary', async () => {
    const theirs = await open(other, 'conv-theirs')
    await setRow(theirs.row.id, {
      closed_at: NOW,
      triage_status: 'completed',
      last_seen_at: SWEEPABLE,
      last_message_excerpt: 'theirs',
    })

    expect(await expire(uid)).toBe(0)
    expect((await rawRow(theirs.row.id)).last_message_excerpt).toBe('theirs')
  })
})

describe('readCloserSession', () => {
  it('returns the bounded closer inputs, and nothing for another tenant', async () => {
    const opened = await open(uid, 'conv-read')
    await setRow(opened.row.id, { last_message_excerpt: 'the message', closed_at: NOW })

    const mine = await readCloser(uid, opened.row.id)
    expect(mine).toMatchObject({
      sessionRunId: opened.row.id,
      activationEpoch: 1,
      triageStatus: 'idle',
      triageAttemptId: null,
      lastTriagedEventIds: [],
      lastMessageExcerpt: 'the message',
    })

    // RLS makes not-owned and not-found the same answer.
    expect(await readCloser(other, opened.row.id)).toBeUndefined()
  })
})

describe('runtime grants', () => {
  it('the sweep and the closer only ever UPDATE — the role has no DELETE here', async () => {
    // Close is an update by design (docs/concepts/session-continuity.mdx layer
    // 1). Assert the grant directly so a future "clean up old sessions" idea
    // fails here rather than at 3am against a tenant's data.
    const granted = await ownerPool.query(
      `SELECT privilege_type FROM information_schema.role_table_grants
        WHERE grantee = 'app_user' AND table_name = 'agent_sessions'`,
    )
    const privileges = granted.rows.map((row) => (row as { privilege_type: string }).privilege_type)
    expect(privileges).toContain('UPDATE')
    expect(privileges).not.toContain('DELETE')
  })
})

describe('the sweep loses to a concurrent heartbeat (Codex db/session-closer.ts:132)', () => {
  it('does NOT close a row a heartbeat refreshed between the SELECT and the UPDATE', async () => {
    // The SELECT picks the row while it is stale; the UPDATE must re-check
    // staleness, not just `closed_at IS NULL`. Otherwise the sweep closes a
    // session that has just come back to life and enqueues it for an LLM-driven
    // resolve pass against a LIVE run — the mid-conversation debrief the grace
    // exists to prevent. Provoked deterministically by refreshing the row
    // between the two statements, which is exactly what the race produces.
    const opened = await open(uid, 'conv-race')
    await setRow(opened.row.id, { last_seen_at: SWEEPABLE })

    // Run the sweep's two statements by hand with the heartbeat interleaved.
    const stale = await withTenant(uid, (tx) =>
      // The same predicate the sweep's SELECT uses.
      tx
        .select({ id: agentSessions.id })
        .from(agentSessions)
        .where(
          and(
            eq(agentSessions.userId, uid),
            isNull(agentSessions.closedAt),
            lt(agentSessions.lastSeenAt, sweepFloor(NOW)),
          ),
        ),
    )
    expect(stale).toHaveLength(1)

    // The user comes back.
    await withTenant(uid, (tx) =>
      heartbeatSession(tx, uid, { agent: 'claude-code', sessionId: 'conv-race' }, NOW),
    )

    // Now the sweep runs for real. It must find nothing.
    expect(await sweep(uid)).toEqual([])
    expect((await rawRow(opened.row.id)).closed_at).toBeNull()
  })
})

describe('listCloserCandidates includes re-armed completed runs (Codex db/session-closer.ts:164)', () => {
  it('selects a completed run holding an event id outside the watermark', async () => {
    // A memory-event row takes its uuidv7 at INSERT and becomes visible at
    // COMMIT, so a transaction straddling the closer's final listing holds an id
    // the watermark never saw. Nothing re-arms `triage_status` for that late
    // commit, so without this leg the event is missed permanently.
    const opened = await open(uid, 'conv-rearm')
    const memoryId = await seedCommitmentMemory(uid)
    // `needs_look` is what keeps such a row in `agent_sessions_closer_idx` at all
    // (issue #183); the attach that lands the late event raises it in the same
    // statement, and a stamp that leaves an event untriaged re-raises it. Both
    // writers are pinned in `needs_look` below — here it is fixture state.
    await setRow(opened.row.id, { closed_at: NOW, triage_status: 'completed', needs_look: true })

    // An event for this run that the watermark does not contain.
    await ownerPool.query(
      `INSERT INTO memory_events (user_id, memory_id, event_kind, actor_kind, payload)
       VALUES ($1, $2, 'create', 'user_mcp', jsonb_build_object('sessionRunId', $3::text))`,
      [uid, memoryId, opened.row.id],
    )

    const ids = (await candidates(uid)).map((row) => row.sessionRunId)
    expect(ids).toContain(opened.row.id)
  })

  it('does NOT select a completed run whose events are all in the watermark', async () => {
    const opened = await open(uid, 'conv-settled')
    const memoryId = await seedCommitmentMemory(uid)
    const inserted = await ownerPool.query(
      `INSERT INTO memory_events (user_id, memory_id, event_kind, actor_kind, payload)
       VALUES ($1, $2, 'create', 'user_mcp', jsonb_build_object('sessionRunId', $3::text))
       RETURNING id`,
      [uid, memoryId, opened.row.id],
    )
    const eventId = (inserted.rows[0] as { id: string }).id
    await setRow(opened.row.id, {
      closed_at: NOW,
      triage_status: 'completed',
      last_triaged_event_ids: JSON.stringify([eventId]),
      // Flagged, so the row is IN the index and the probe really does run — the
      // exclusion below is the EXISTS leg's answer, not the index predicate's.
      needs_look: true,
    })

    expect((await candidates(uid)).map((row) => row.sessionRunId)).not.toContain(opened.row.id)
  })

  it('still never selects an overflowed run, however many untriaged events it holds', async () => {
    const opened = await open(uid, 'conv-over')
    const memoryId = await seedCommitmentMemory(uid)
    await setRow(opened.row.id, {
      closed_at: NOW,
      triage_status: 'overflowed',
      needs_look: true,
    })
    await ownerPool.query(
      `INSERT INTO memory_events (user_id, memory_id, event_kind, actor_kind, payload)
       VALUES ($1, $2, 'create', 'user_mcp', jsonb_build_object('sessionRunId', $3::text))`,
      [uid, memoryId, opened.row.id],
    )

    expect((await candidates(uid)).map((row) => row.sessionRunId)).not.toContain(opened.row.id)
  })

  it('keeps another tenant events out of this tenant re-arm check', async () => {
    const mine = await open(uid, 'conv-mine-rearm')
    const theirMemory = await seedCommitmentMemory(other)
    await setRow(mine.row.id, { closed_at: NOW, triage_status: 'completed', needs_look: true })
    // An event owned by the OTHER tenant that names this tenant's run id.
    await ownerPool.query(
      `INSERT INTO memory_events (user_id, memory_id, event_kind, actor_kind, payload)
       VALUES ($1, $2, 'create', 'user_mcp', jsonb_build_object('sessionRunId', $3::text))`,
      [other, theirMemory, mine.row.id],
    )

    expect((await candidates(uid)).map((row) => row.sessionRunId)).not.toContain(mine.row.id)
  })
})

describe('stamped provenance never resurrects the run (audit P2)', () => {
  it('leaves closed_at and activation_epoch untouched on a closed row', async () => {
    // The whole reason `stampedSessionRunId` exists. Routing the closer's
    // resolve through the normal attach path would take the resurrect branch on
    // a lease-expired row — clearing closed_at, bumping the epoch, and failing
    // the closer's own fenced write-back.
    const opened = await open(uid, 'conv-stamp')
    await setRow(opened.row.id, { last_seen_at: SWEEPABLE })
    await sweep(uid)
    const before = await rawRow(opened.row.id)

    const memoryId = await seedCommitmentMemory(uid)
    const commitment = await createCommitment({ userId: uid, memoryId, actorKind: 'user_mcp' })
    await transitionCommitment({
      userId: uid,
      commitmentId: commitment.id,
      to: 'resolved',
      actorKind: 'worker',
      expectedFrom: 'open',
      stampedSessionRunId: opened.row.id,
    })

    const after = await rawRow(opened.row.id)
    expect(after.closed_at).toEqual(before.closed_at)
    expect(after.activation_epoch).toBe(before.activation_epoch)
    expect(after.last_seen_at).toEqual(before.last_seen_at)

    // And the provenance really did land on the audit event.
    const events = await ownerPool.query(
      `SELECT payload->>'sessionRunId' AS run FROM memory_events
        WHERE user_id = $1 AND memory_id = $2 AND event_kind = 'resolve'`,
      [uid, memoryId],
    )
    expect(events.rows).toHaveLength(1)
    expect((events.rows[0] as { run: string }).run).toBe(opened.row.id)
  })

  it('the compare-and-set makes a lost race write NOTHING', async () => {
    // Codex core/write/commitments.ts:240. Two callers both observe 'open'; the
    // second must not append a duplicate resolve event under its own provenance.
    const memoryId = await seedCommitmentMemory(uid)
    const commitment = await createCommitment({ userId: uid, memoryId, actorKind: 'user_mcp' })
    await transitionCommitment({
      userId: uid,
      commitmentId: commitment.id,
      to: 'resolved',
      actorKind: 'worker',
      expectedFrom: 'open',
    })

    await expect(
      transitionCommitment({
        userId: uid,
        commitmentId: commitment.id,
        to: 'resolved',
        actorKind: 'worker',
        expectedFrom: 'open',
      }),
    ).rejects.toMatchObject({ name: 'CommitmentStateChangedError' })

    const events = await ownerPool.query(
      `SELECT count(*)::int AS n FROM memory_events
        WHERE user_id = $1 AND memory_id = $2 AND event_kind = 'resolve'`,
      [uid, memoryId],
    )
    expect((events.rows[0] as { n: number }).n).toBe(1)
  })
})

describe('the resolve-path epoch fence catches an erasure racing the write (issue #185)', () => {
  it('rejects a stale-epoch resolve with SessionEpochFencedError and writes NOTHING (erasure already committed)', async () => {
    // The BASELINE case: erasure has already fully committed by the time the
    // closer writes, so this exercises the epoch-mismatch detection itself
    // without any lock contention — the closer's FOR UPDATE read just runs
    // against the already-current row. It does NOT exercise the genuine
    // concurrency bug the auditor found (an earlier revision's EXISTS(...)
    // predicate was unsound under EvalPlanQual specifically when the closer's
    // statement had to BLOCK on erasure's still-open row lock and then wake).
    // See the next test for the real two-connection race that proves that.
    const opened = await open(uid, 'conv-erasure-race')
    const before = await rawRow(opened.row.id)
    const staleEpoch = before.activation_epoch as number

    const memoryId = await seedCommitmentMemory(uid)
    const commitment = await createCommitment({ userId: uid, memoryId, actorKind: 'user_mcp' })

    // Erasure commits BETWEEN the closer's outer check (which observed
    // staleEpoch) and its write below — bumping activation_epoch on every row
    // of the account in the same statement as the PII redaction.
    await withTenant(uid, (tx) => eraseAccountData(tx, uid, NOW))
    const afterErasure = await rawRow(opened.row.id)
    expect(afterErasure.activation_epoch).not.toBe(staleEpoch)

    await expect(
      transitionCommitment({
        userId: uid,
        commitmentId: commitment.id,
        to: 'resolved',
        actorKind: 'worker',
        expectedFrom: 'open',
        stampedSessionRunId: opened.row.id,
        // The STALE epoch the closer's outer check observed, before erasure.
        stampedSessionEpoch: staleEpoch,
      }),
    ).rejects.toBeInstanceOf(SessionEpochFencedError)

    // Nothing landed: the commitment is still open, and no resolve event was
    // appended under the closer's (now-stale) provenance.
    const commitmentRow = await ownerPool.query('SELECT status FROM commitments WHERE id = $1', [
      commitment.id,
    ])
    expect((commitmentRow.rows[0] as { status: string }).status).toBe('open')
    const events = await ownerPool.query(
      `SELECT count(*)::int AS n FROM memory_events
        WHERE user_id = $1 AND memory_id = $2 AND event_kind = 'resolve'`,
      [uid, memoryId],
    )
    expect((events.rows[0] as { n: number }).n).toBe(0)
  })

  it('rejects a resolve whose lock wait genuinely spans a still-open erasure (real two-connection race)', async () => {
    // THE DECISIVE TEST. An epoch check folded into the commitment UPDATE's own
    // WHERE (an earlier revision's EXISTS(...) predicate) looked equivalent to
    // the shipped lock-then-read but was unsound under EvalPlanQual: Postgres
    // re-checks a blocked-then-woken UPDATE's OWN target row against the fresh
    // tuple, but a sub-SELECT against another table inside that same WHERE
    // still runs under the statement's ORIGINAL snapshot — so it could still
    // read a pre-erasure epoch even after erasure had already committed. The
    // sequential test above cannot exercise that bug: it never makes the
    // closer's statement actually BLOCK on erasure's row lock, so it would
    // pass even against the unsound EXISTS(...) construction. This test does:
    // erasure's transaction is driven all the way through (the commitments
    // redaction AND the agent_sessions epoch bump — both inside one
    // transaction) and held OPEN, uncommitted, on its own connection; the
    // closer's transitionCommitment is then started on a SEPARATE connection,
    // and the test polls `pg_locks` to PROVE its row-lock wait is genuinely
    // under way — not merely assumed from promise ordering — before erasure is
    // released to commit.
    const opened = await open(uid, 'conv-erasure-live-race')
    const before = await rawRow(opened.row.id)
    const staleEpoch = before.activation_epoch as number

    const memoryId = await seedCommitmentMemory(uid)
    const commitment = await createCommitment({ userId: uid, memoryId, actorKind: 'user_mcp' })

    let eraseReady: () => void = () => undefined
    let releaseErase: () => void = () => undefined
    const eraseIsReady = new Promise<void>((resolve) => {
      eraseReady = resolve
    })
    const eraseCanCommit = new Promise<void>((resolve) => {
      releaseErase = resolve
    })

    // Connection 1: erasure. Runs eraseAccountData to full completion (the
    // commitments redaction, then the epoch bump — both land inside this one
    // transaction) and then holds the transaction OPEN, uncommitted, until
    // released. By the time it signals ready it holds the row lock on every
    // commitment of this account, this one included.
    const eraseTx = withTenant(uid, async (tx) => {
      await eraseAccountData(tx, uid, NOW)
      eraseReady()
      await eraseCanCommit
    })
    await eraseIsReady

    // Connection 2: the closer's write, started while erasure's transaction is
    // STILL OPEN and still holding the lock.
    const resolvePromise = transitionCommitment({
      userId: uid,
      commitmentId: commitment.id,
      to: 'resolved',
      actorKind: 'worker',
      expectedFrom: 'open',
      stampedSessionRunId: opened.row.id,
      // The epoch the closer's OUTER pre-resolve check observed BEFORE erasure
      // started — genuinely stale by the time this write is attempted.
      stampedSessionEpoch: staleEpoch,
    })

    // PROVE the block: poll pg_locks for a waiting `transactionid` lock — the
    // signature of one session queued behind another transaction's row lock
    // (Postgres implements a row-lock wait as waiting on the lock holder's
    // transaction id). Without this, releasing erasure immediately could let
    // the two promises settle in whichever order the scheduler happened to
    // pick, and the test would pass without ever exercising a real wait.
    await waitFor(async () => {
      const r = await ownerPool.query(
        `SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'transactionid' AND NOT granted`,
      )
      return (r.rows[0] as { n: number }).n >= 1
    })

    // Release erasure: its transaction commits (redaction + epoch bump land
    // together), freeing the row lock the closer's statement was queued on.
    releaseErase()
    await eraseTx

    // The closer's blocked read wakes, resumes on a FRESH statement (the
    // mechanism under test), sees the bumped epoch, and aborts — nothing
    // written.
    await expect(resolvePromise).rejects.toBeInstanceOf(SessionEpochFencedError)

    const commitmentRow = await ownerPool.query('SELECT status FROM commitments WHERE id = $1', [
      commitment.id,
    ])
    expect((commitmentRow.rows[0] as { status: string }).status).toBe('open')
    const events = await ownerPool.query(
      `SELECT count(*)::int AS n FROM memory_events
        WHERE user_id = $1 AND memory_id = $2 AND event_kind = 'resolve'`,
      [uid, memoryId],
    )
    expect((events.rows[0] as { n: number }).n).toBe(0)
  })

  it('still resolves normally when the epoch has NOT moved', async () => {
    // The guard must not be a no-op false-positive: a pass whose epoch is
    // genuinely still current writes exactly as before.
    const opened = await open(uid, 'conv-epoch-current')
    const row = await rawRow(opened.row.id)

    const memoryId = await seedCommitmentMemory(uid)
    const commitment = await createCommitment({ userId: uid, memoryId, actorKind: 'user_mcp' })

    await transitionCommitment({
      userId: uid,
      commitmentId: commitment.id,
      to: 'resolved',
      actorKind: 'worker',
      expectedFrom: 'open',
      stampedSessionRunId: opened.row.id,
      stampedSessionEpoch: row.activation_epoch as number,
    })

    const commitmentRow = await ownerPool.query('SELECT status FROM commitments WHERE id = $1', [
      commitment.id,
    ])
    expect((commitmentRow.rows[0] as { status: string }).status).toBe('resolved')
  })
})

describe('closer vs user race, against real Postgres (delta audit P1)', () => {
  it('appends exactly ONE resolve event when both paths resolve the same commitment', async () => {
    // The asymmetric race: the closer's write was guarded, the interactive
    // MCP/REST path was not. The FSM trigger returns early on
    // OLD.status = NEW.status, so the unguarded UPDATE matched an
    // already-resolved row, re-stamped resolved_at, and appended a SECOND
    // resolve event under the user's provenance — a duplicated audit trail that
    // also double-counts the commitment-recall metric the closer is measured on.
    const opened = await open(uid, 'conv-race-user')
    await setRow(opened.row.id, { last_seen_at: SWEEPABLE })
    await sweep(uid)

    const memoryId = await seedCommitmentMemory(uid)
    const commitment = await createCommitment({ userId: uid, memoryId, actorKind: 'user_mcp' })

    // The closer wins: guarded CAS from 'open', stamping the run's provenance.
    await transitionCommitment({
      userId: uid,
      commitmentId: commitment.id,
      to: 'resolved',
      actorKind: 'worker',
      expectedFrom: 'open',
      stampedSessionRunId: opened.row.id,
    })

    // The user's request, which observed 'open' before the closer committed.
    // It must not write; it loses the CAS.
    await expect(
      transitionCommitment({
        userId: uid,
        commitmentId: commitment.id,
        to: 'resolved',
        actorKind: 'user_mcp',
        expectedFrom: 'open',
      }),
    ).rejects.toMatchObject({ name: 'CommitmentStateChangedError' })

    const events = await ownerPool.query(
      `SELECT actor_kind, payload->>'sessionRunId' AS run FROM memory_events
        WHERE user_id = $1 AND memory_id = $2 AND event_kind = 'resolve'`,
      [uid, memoryId],
    )
    expect(events.rows).toHaveLength(1)
    // The single surviving event belongs to the winner, with its provenance.
    expect(events.rows[0]).toMatchObject({ actor_kind: 'worker', run: opened.row.id })
  })

  it('does not bump resolved_at when the loser is rejected', async () => {
    const memoryId = await seedCommitmentMemory(uid)
    const commitment = await createCommitment({ userId: uid, memoryId, actorKind: 'user_mcp' })
    await transitionCommitment({
      userId: uid,
      commitmentId: commitment.id,
      to: 'resolved',
      actorKind: 'worker',
      expectedFrom: 'open',
    })
    const first = await ownerPool.query(
      'SELECT resolved_at, updated_at FROM commitments WHERE id = $1',
      [commitment.id],
    )

    await expect(
      transitionCommitment({
        userId: uid,
        commitmentId: commitment.id,
        to: 'resolved',
        actorKind: 'user_mcp',
        expectedFrom: 'open',
      }),
    ).rejects.toMatchObject({ name: 'CommitmentStateChangedError' })

    const after = await ownerPool.query(
      'SELECT resolved_at, updated_at FROM commitments WHERE id = $1',
      [commitment.id],
    )
    expect(after.rows[0]).toEqual(first.rows[0])
  })
})

/**
 * `needs_look` — the discriminator that lets SETTLED history leave the closer's
 * candidate index (issue #183).
 *
 * The flag is a promise, and the promise is one-directional: **false means this
 * run holds no provenance event outside `last_triaged_event_ids`.** A false
 * negative loses that event permanently, because a settled `completed` row is
 * not in `agent_sessions_closer_idx` and so is never visited again. So what is
 * pinned here is every writer that can leave a row `completed`, not the read.
 */
describe('needs_look', () => {
  const ATTEMPT = '99999999-9999-4999-8999-999999999999'

  /** A closed, claimed run — the state `finishSessionTriage` is fenced against. */
  async function claimedRun(sessionId: string): Promise<string> {
    const opened = await open(uid, sessionId)
    await setRow(opened.row.id, { last_seen_at: SWEEPABLE })
    await sweep(uid)
    await withTenant(uid, (tx) =>
      claimSessionTriage(tx, uid, {
        sessionRunId: opened.row.id,
        activationEpoch: 1,
        observedAttemptId: null,
        attemptId: ATTEMPT,
      }),
    )
    return opened.row.id
  }

  async function seedRunEvent(userId: string, runId: string): Promise<string> {
    const memoryId = await seedCommitmentMemory(userId)
    const inserted = await ownerPool.query(
      `INSERT INTO memory_events (user_id, memory_id, event_kind, actor_kind, payload)
       VALUES ($1, $2, 'create', 'user_mcp', jsonb_build_object('sessionRunId', $3::text))
       RETURNING id`,
      [userId, memoryId, runId],
    )
    return (inserted.rows[0] as { id: string }).id
  }

  const finish = (runId: string, visibleEventIds: string[]) =>
    withTenant(uid, (tx) =>
      finishSessionTriage(tx, uid, {
        sessionRunId: runId,
        activationEpoch: 1,
        attemptId: ATTEMPT,
        triageStatus: 'completed',
        visibleEventIds,
        clearExcerpt: true,
      }),
    )

  it('is CLEARED when the watermark the closer stamps covers every event', async () => {
    const runId = await claimedRun('conv-needs-clear')
    const eventId = await seedRunEvent(uid, runId)
    await setRow(runId, { needs_look: true })

    expect(await finish(runId, [eventId])).toBe(true)
    expect((await rawRow(runId)).needs_look).toBe(false)
    // …and the row therefore drops out of the candidate scan for good.
    expect((await candidates(uid)).map((row) => row.sessionRunId)).not.toContain(runId)
  })

  it('is SET by the stamp itself when an event landed outside that watermark', async () => {
    // The late-commit race, reproduced at the only point it is observable: the
    // closer took its listing, an attaching transaction committed, and the stamp
    // now writes a watermark that is already stale. The recompute runs on a
    // fresh statement snapshot, so it sees the event the listing missed.
    const runId = await claimedRun('conv-needs-race')
    const stampedId = await seedRunEvent(uid, runId)
    const lateId = await seedRunEvent(uid, runId)
    expect(lateId).not.toBe(stampedId)

    expect(await finish(runId, [stampedId])).toBe(true)
    const row = await rawRow(runId)
    expect(row.triage_status).toBe('completed')
    expect(row.needs_look).toBe(true)
    // Which is the whole point: the run is still a candidate, so the late event
    // is triaged on the next pass instead of being lost.
    expect((await candidates(uid)).map((row) => row.sessionRunId)).toContain(runId)
  })

  it('is not touched by a stamp the epoch fence rejected', async () => {
    const runId = await claimedRun('conv-needs-fenced')
    await seedRunEvent(uid, runId)
    await setRow(runId, { needs_look: false, activation_epoch: 2 })

    expect(await finish(runId, [])).toBe(false)
    // A no-op write-back must stay a no-op: the recompute belongs to the stamp.
    expect((await rawRow(runId)).needs_look).toBe(false)
  })

  it('is RAISED by a provenance attach that lands on a completed run', async () => {
    // The other half of the handshake: when the stamper holds the row lock, the
    // attaching transaction is the one that observes `completed` and re-arms.
    const opened = await open(uid, 'conv-needs-attach')
    await setRow(opened.row.id, { triage_status: 'completed' })
    const memoryId = await seedCommitmentMemory(uid)

    await withTenant(uid, (tx) =>
      resolveSessionProvenance(tx, uid, { sessionRunId: opened.row.id, now: NOW }),
    )
    expect(memoryId).toBeDefined()

    const row = await rawRow(opened.row.id)
    expect(row.needs_look).toBe(true)
    // The status re-arm and the flag are the same signal, written together.
    expect(row.triage_status).toBe('idle')
  })

  it('leaves an idle run unflagged, so ordinary traffic adds no index churn', async () => {
    const opened = await open(uid, 'conv-needs-idle')
    await withTenant(uid, (tx) =>
      resolveSessionProvenance(tx, uid, { sessionRunId: opened.row.id, now: NOW }),
    )
    expect((await rawRow(opened.row.id)).needs_look).toBe(false)
  })
})

/**
 * A resurrect RESETS the closer backoff (issue #184): the row is reopening for
 * a reason that has nothing to do with why a past closer pass may have
 * failed, so a stale wait must not survive to gate the NEXT time it closes.
 */
describe('a resurrect resets the closer backoff', () => {
  it('clears a stale backoff the moment a new write reopens the row', async () => {
    const opened = await open(uid, 'conv-backoff-resurrect')
    await setRow(opened.row.id, { last_seen_at: SWEEPABLE })
    await sweep(uid)
    await setRow(opened.row.id, {
      closer_failure_count: 3,
      closer_next_attempt_at: new Date(NOW.getTime() + 60 * 60 * 1000),
    })

    // Stale-lease attach: the row is closed, so this takes the resurrect branch.
    await withTenant(uid, (tx) =>
      resolveSessionProvenance(tx, uid, { sessionRunId: opened.row.id, now: NOW }),
    )

    const row = await rawRow(opened.row.id)
    expect(row.closed_at).toBeNull()
    expect(row.activation_epoch).toBe(2)
    expect(row.closer_failure_count).toBe(0)
    expect(row.closer_next_attempt_at).toBeNull()
  })
})

/**
 * THE COST MODEL, asserted against a real planner (issue #183).
 *
 * The bug this migration fixes is not a wrong answer, it is a wrong SHAPE: the
 * candidate scan used to walk — and pay an `EXISTS` probe on — every `completed`
 * row the tenant had ever accumulated, oldest first, because `completed` is the
 * terminal state of the happy path and `LIMIT` bounds rows RETURNED, not rows
 * examined. A behavioural test cannot see that; only the plan can.
 *
 * `enable_seqscan = off` for the same reason the `memory_events_session_idx`
 * assertion uses it (session-events-read.int.test.ts): a small fixture table is
 * always cheaper to seq-scan, so the index path has to be costed to be observed.
 * The predicate is the SHIPPED one — `closerCandidatePredicate`, rendered through
 * drizzle's dialect — so this cannot pass against a transcription that has
 * drifted from the statement the closer actually runs.
 */
describe('agent_sessions_closer_idx', () => {
  interface PlanNode {
    'Node Type': string
    'Index Name'?: string
    'Relation Name'?: string
    'Actual Loops': number
    'Actual Rows': number
    'Rows Removed by Filter'?: number
    Plans?: PlanNode[]
  }

  /** Seed `count` SETTLED completed rows: triaged, unflagged, nothing outstanding. */
  async function seedSettledHistory(userId: string, count: number, tag: string): Promise<void> {
    await ownerPool.query(
      `INSERT INTO agent_sessions
         (user_id, agent, session_id, source, selector, closed_at, last_seen_at, triage_status)
       SELECT $1, 'claude-code', $2 || g, 'startup', '{"kind":"all"}'::jsonb,
              $3::timestamptz - (g || ' minutes')::interval,
              $3::timestamptz - (g || ' minutes')::interval,
              'completed'
         FROM generate_series(1, $4::int) g`,
      [userId, tag, NOW.toISOString(), count],
    )
    await ownerPool.query('ANALYZE agent_sessions')
  }

  /** The shipped candidate statement, EXPLAINed with real counters. */
  async function planCandidateScan(userId: string, now: Date = NOW): Promise<PlanNode> {
    const query = new QueryBuilder()
      .select({ id: agentSessions.id, activationEpoch: agentSessions.activationEpoch })
      .from(agentSessions)
      .where(closerCandidatePredicate(userId, now))
      .orderBy(agentSessions.closedAt)
      .limit(50)
      .toSQL()
    const conn = await ownerPool.connect()
    try {
      await conn.query('BEGIN')
      await conn.query('SET LOCAL enable_seqscan = off')
      const explained = await conn.query(
        `EXPLAIN (ANALYZE, FORMAT JSON) ${query.sql}`,
        query.params as unknown[],
      )
      await conn.query('ROLLBACK')
      const plan = explained.rows[0] as { 'QUERY PLAN': Array<{ Plan: PlanNode }> }
      return plan['QUERY PLAN'][0]!.Plan
    } finally {
      conn.release()
    }
  }

  function walk(node: PlanNode): PlanNode[] {
    return [node, ...(node.Plans ?? []).flatMap(walk)]
  }

  /**
   * Index names anywhere in the plan. Read as a SET rather than off a fixed node,
   * because a plain index scan and a bitmap scan put the name at different depths
   * and the property under test is which index answers, not which shape wins.
   */
  const indexNames = (plan: PlanNode): string[] =>
    walk(plan)
      .map((node) => node['Index Name'])
      .filter((name): name is string => name !== undefined)

  /** How many times the untriaged-event probe actually ran. THE cost signal. */
  const probeLoops = (plan: PlanNode): number =>
    walk(plan)
      .filter((node) => node['Relation Name'] === 'memory_events')
      .reduce((total, node) => total + node['Actual Loops'], 0)

  /** Rows the candidate scan emitted for `agent_sessions`. */
  const scanRows = (plan: PlanNode): number =>
    walk(plan)
      .filter((node) => node['Relation Name'] === 'agent_sessions')
      .reduce((total, node) => total + node['Actual Rows'], 0)

  /**
   * Rows the scan VISITED and threw away. The counter the old index predicate
   * moves: a settled row it still admits is examined and discarded here, so this
   * is where "the work grows with history" becomes visible even when the rows
   * returned and the probes paid do not change.
   */
  const rowsDiscarded = (plan: PlanNode): number =>
    walk(plan)
      .filter((node) => node['Relation Name'] === 'agent_sessions')
      .reduce((total, node) => total + (node['Rows Removed by Filter'] ?? 0), 0)

  it('serves the candidate scan, and its cost does not grow with settled history', async () => {
    // One genuine backlog row and one FLAGGED completed row that really does hold
    // an untriaged event, so the probe has work to do and a flat count later is a
    // property rather than an empty scan.
    const backlog = await open(uid, 'conv-plan-backlog')
    await setRow(backlog.row.id, { closed_at: NOW, triage_status: 'idle' })
    const flagged = await open(uid, 'conv-plan-flagged')
    await setRow(flagged.row.id, { closed_at: NOW, triage_status: 'completed', needs_look: true })
    const memoryId = await seedCommitmentMemory(uid)
    await ownerPool.query(
      `INSERT INTO memory_events (user_id, memory_id, event_kind, actor_kind, payload)
       VALUES ($1, $2, 'create', 'user_mcp', jsonb_build_object('sessionRunId', $3::text))`,
      [uid, memoryId, flagged.row.id],
    )
    await seedSettledHistory(uid, 200, 'settled-a-')

    const before = await planCandidateScan(uid)
    expect(indexNames(before)).toContain('agent_sessions_closer_idx')
    expect(indexNames(before)).toContain('memory_events_session_idx')
    // Exactly one probe — the single flagged row. The 200 settled rows are not in
    // the index at all, so the scan never reaches them to filter them out.
    expect(probeLoops(before)).toBe(1)
    expect(scanRows(before)).toBe(2)
    // Nothing is examined only to be thrown away: the settled rows are not there.
    expect(rowsDiscarded(before)).toBe(0)
    expect(await candidates(uid)).toHaveLength(2)

    // Ten times the history, same backlog. Before 0034 this multiplied the probe
    // count by ten; that it no longer does is the entire point of the change.
    await seedSettledHistory(uid, 2000, 'settled-b-')
    const after = await planCandidateScan(uid)
    expect(indexNames(after)).toContain('agent_sessions_closer_idx')
    expect(probeLoops(after)).toBe(probeLoops(before))
    expect(scanRows(after)).toBe(scanRows(before))
    expect(rowsDiscarded(after)).toBe(rowsDiscarded(before))
  })

  /**
   * THE BACKOFF GATE, EXPLAINed (issue #184). `closer_next_attempt_at <= now()`
   * cannot live in the partial index the way `needs_look` does — the value
   * depends on the CALL TIME, and a partial index predicate must be IMMUTABLE,
   * so `CREATE INDEX` would refuse it outright. This proves what that leaves
   * behind: still exactly one index answering the scan, and the backed-off row
   * showing up as a `Filter` discard rather than a second probe.
   */
  it('the backoff gate is a WHERE-only Filter, never a second index or probe', async () => {
    const backedOff = await open(uid, 'conv-plan-backoff')
    await setRow(backedOff.row.id, {
      closed_at: NOW,
      triage_status: 'idle',
      closer_next_attempt_at: new Date(NOW.getTime() + 60 * 60 * 1000),
    })
    const ready = await open(uid, 'conv-plan-ready')
    await setRow(ready.row.id, { closed_at: NOW, triage_status: 'idle' })
    await ownerPool.query('ANALYZE agent_sessions')

    const plan = await planCandidateScan(uid)
    // `agent_sessions_closer_idx` serves the scan; the untriaged-event probe's
    // OWN index may still appear in the STATIC plan (both rows are `idle`, so
    // the planner can leave the `EXISTS` SubPlan in the tree even though the
    // `triage_status <> 'completed'` leg short-circuits it before it ever
    // runs) — zero ACTUAL loops is the property that matters, not the node's
    // absence.
    expect(indexNames(plan)).toContain('agent_sessions_closer_idx')
    expect(probeLoops(plan)).toBe(0)
    expect(scanRows(plan)).toBe(1)
    expect(rowsDiscarded(plan)).toBe(1)
    expect((await candidates(uid)).map((row) => row.sessionRunId)).toEqual([ready.row.id])
  })

  /**
   * THE BEHAVIOURAL PROOF the plan assertion above only implies: sorted oldest
   * `closed_at` first, an ungated backed-off row would sit at the FRONT of
   * every bounded batch forever — exactly the starvation issue #184 exists to
   * fix. With the gate, a LIMIT with room for only one row skips straight past
   * it to the newer, ready one.
   */
  it('a backed-off row does not occupy the batch window — a newer candidate is returned past it', async () => {
    const older = await open(uid, 'conv-plan-older')
    await setRow(older.row.id, {
      closed_at: new Date(NOW.getTime() - 60_000),
      triage_status: 'idle',
      closer_next_attempt_at: new Date(NOW.getTime() + 60 * 60 * 1000),
    })
    const newer = await open(uid, 'conv-plan-newer')
    await setRow(newer.row.id, { closed_at: NOW, triage_status: 'idle' })

    expect((await candidates(uid, 1)).map((row) => row.sessionRunId)).toEqual([newer.row.id])
    // And once its window elapses, it is selected too — self-healing, not lost.
    const past = new Date(NOW.getTime() + 61 * 60 * 1000)
    const ids = (await candidates(uid, 100, past)).map((row) => row.sessionRunId)
    expect(ids).toContain(older.row.id)
  })
})

/**
 * MIGRATION 0034's BACKFILL, run against real fixtures.
 *
 * The narrowed index makes `needs_look = false` load-bearing: a `completed` row
 * that carries it is dropped from the closer's candidate scan permanently. The
 * column default declares every pre-existing row settled, so the backfill is the
 * only thing standing between an existing untriaged event and silent loss — and
 * it is a one-shot statement no other test can reach, because `runMigrations()`
 * is idempotent and has already run by the time this suite starts.
 *
 * So the statement is READ OUT OF THE MIGRATION FILE and executed here. A copy
 * pasted into the test would pass while the shipped SQL rotted.
 */
describe('0034 needs_look backfill', () => {
  /** The backfill UPDATE, verbatim from the shipped migration. */
  async function backfillStatement(): Promise<string> {
    const sqlText = await readFile(
      new URL('../../migrations/0034_session_closer_needs_look.sql', import.meta.url),
      'utf8',
    )
    const statements = sqlText.split('--> statement-breakpoint')
    // The statement is preceded by its own `--` rationale, so match the first
    // line that OPENS a statement rather than the start of the segment.
    const update = statements.find((statement) => /^\s*UPDATE\b/m.test(statement))
    if (update === undefined) throw new Error('0034 no longer contains a backfill UPDATE')
    return update
  }

  /** A row in `status`, closed or not, plus one event that the watermark misses. */
  async function seedUntriaged(
    sessionId: string,
    status: string,
    closed: boolean,
  ): Promise<string> {
    const opened = await open(uid, sessionId)
    await setRow(opened.row.id, {
      triage_status: status,
      ...(closed ? { closed_at: NOW } : {}),
    })
    const memoryId = await seedCommitmentMemory(uid)
    await ownerPool.query(
      `INSERT INTO memory_events (user_id, memory_id, event_kind, actor_kind, payload)
       VALUES ($1, $2, 'create', 'user_mcp', jsonb_build_object('sessionRunId', $3::text))`,
      [uid, memoryId, opened.row.id],
    )
    return opened.row.id
  }

  it('flags every completed run holding an untriaged event, OPEN ones included', async () => {
    // The open row is the case a `closed_at IS NOT NULL` backfill would miss. The
    // Stop handshake stamps `completed` on a LEASED-OPEN row, and `closeSession`
    // stamps `closed_at` and nothing else — no recompute runs on close — so the
    // flag this statement leaves is the flag the index uses forever after.
    const openCompleted = await seedUntriaged('conv-backfill-open', 'completed', false)
    const closedCompleted = await seedUntriaged('conv-backfill-closed', 'completed', true)
    const overflowed = await seedUntriaged('conv-backfill-over', 'overflowed', true)

    // Settled: its only event is already in the watermark.
    const settled = await open(uid, 'conv-backfill-settled')
    const settledMemory = await seedCommitmentMemory(uid)
    const inserted = await ownerPool.query(
      `INSERT INTO memory_events (user_id, memory_id, event_kind, actor_kind, payload)
       VALUES ($1, $2, 'create', 'user_mcp', jsonb_build_object('sessionRunId', $3::text))
       RETURNING id`,
      [uid, settledMemory, settled.row.id],
    )
    await setRow(settled.row.id, {
      closed_at: NOW,
      triage_status: 'completed',
      last_triaged_event_ids: JSON.stringify([(inserted.rows[0] as { id: string }).id]),
    })

    // Every row starts at the column default — the state the migration inherits.
    await ownerPool.query('UPDATE agent_sessions SET needs_look = false')
    await ownerPool.query(await backfillStatement())

    const flagOf = async (id: string) => (await rawRow(id)).needs_look
    expect(await flagOf(openCompleted)).toBe(true)
    expect(await flagOf(closedCompleted)).toBe(true)
    expect(await flagOf(settled.row.id)).toBe(false)
    // `overflowed` is terminal and never a candidate, flagged or not.
    expect(await flagOf(overflowed)).toBe(false)

    // The open row is not yet scannable — the index still requires a close — but
    // it becomes a candidate the moment it closes, which is the whole point.
    expect((await candidates(uid)).map((row) => row.sessionRunId)).not.toContain(openCompleted)
    await setRow(openCompleted, { closed_at: NOW })
    expect((await candidates(uid)).map((row) => row.sessionRunId)).toContain(openCompleted)
  })
})
