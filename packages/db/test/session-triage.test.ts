// SPDX-License-Identifier: Apache-2.0
// The Stop-nudge handshake, pinned without a database (issue #166 step 7a;
// docs/concepts/session-continuity.mdx layer 4).
//
// Two things are asserted here, and neither needs Postgres:
//
//   1. THE ENTRY RULE AND THE DEBOUNCE, as a total matrix over
//      `triage_status` x untriaged-signal x turns/elapsed. `evaluateTriageEntry`
//      is a pure function precisely so the page's table can be transcribed into
//      a test rather than reconstructed from query behaviour.
//   2. THE ATTEMPT-ID FENCE and the begin/complete watermark arithmetic, over a
//      fake tenant tx that replays the reads each statement takes. A real
//      two-writer race is not deterministic; what IS deterministic — and what
//      the fence keys on — is the observation sequence, which the fake scripts
//      exactly.
//
// The end-to-end path with real RLS lives in
// packages/db/test/integration/session-triage.int.test.ts.
import { MAX_TRIAGE_ATTEMPT_LOG, SESSION_LEASE_MS } from '@3ngram/schema'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/** Scripted pages for the listSessionEvents machinery both statements reuse. */
let eventPages: { items: { id: string }[]; nextCursor?: string | undefined; truncated: boolean }[] =
  []
const listSessionEvents = vi.fn(async () => {
  const page = eventPages.shift()
  if (page === undefined) return { items: [], nextCursor: undefined, truncated: false }
  return { items: page.items, nextCursor: page.nextCursor, truncated: page.truncated }
})
vi.mock('../src/session-events-read.js', () => ({
  listSessionEvents: (...args: unknown[]) => listSessionEvents(...(args as [])),
}))

const {
  AgentSessionTriageConflictError,
  beginSessionTriage,
  completeSessionTriage,
  evaluateTriageEntry,
} = await import('../src/session-triage.js')
const { AgentSessionNotFoundError } = await import('../src/session-lifecycle.js')

const USER = '00000000-0000-7000-8000-000000000001'
const RUN = '01890b6e-0000-7000-8000-0000000000aa'
const ATTEMPT = '01890b6e-0000-7000-8000-0000000000bb'
const OTHER_ATTEMPT = '01890b6e-0000-7000-8000-0000000000cc'
const NOW = new Date('2026-08-23T12:00:00.000Z')
const KEY = { agent: 'claude-code', sessionId: 'conv-abc' }

const THRESHOLDS = {
  minTurns: 3,
  minElapsedMs: 10 * 60_000,
  minAttemptAgeMs: 30_000,
  rearmCooldownMs: 30 * 60_000,
}

// ---------------------------------------------------------------------------
// 1. The entry rule + the debounce
// ---------------------------------------------------------------------------

const STATUSES = ['idle', 'pending', 'completed', 'expired', 'overflowed'] as const

/** Defaults chosen so nothing but the axis under test can arm: no signal, no substance. */
function entry(over: Partial<Parameters<typeof evaluateTriageEntry>[0]> = {}) {
  return evaluateTriageEntry({
    live: true,
    triageStatus: 'idle',
    untriagedEvent: false,
    turnCount: 0,
    elapsedMs: 0,
    thresholds: THRESHOLDS,
    ...over,
  })
}

describe('the entry rule (triage_status x signal)', () => {
  it('declines every status on a row that is not leased-open', () => {
    // (b) of the closer-coexistence contract: begin must NEVER arm a closed row.
    // It is checked FIRST, so no status and no amount of signal can get past it.
    for (const triageStatus of STATUSES) {
      expect(entry({ live: false, triageStatus, untriagedEvent: true, turnCount: 99 })).toEqual({
        arm: false,
        reason: 'not-live',
      })
    }
  })

  it('never re-enters an overflowed run — terminal means terminal', () => {
    expect(entry({ triageStatus: 'overflowed', untriagedEvent: true, turnCount: 99 })).toEqual({
      arm: false,
      reason: 'terminal',
    })
  })

  it('declines a pending run so a later Stop finishes it instead of injecting again', () => {
    // The page: a later ordinary Stop that finds `pending` "applies the same
    // complete-or-expire rule and does not inject again".
    expect(entry({ triageStatus: 'pending', untriagedEvent: true, turnCount: 99 })).toEqual({
      arm: false,
      reason: 'pending',
    })
  })

  // The age guard on the `pending` decline (issue #188). `pending` publishes the
  // attempt token, which is the CAPABILITY to finalize; below the floor the
  // caller is far more likely to be a sibling process racing the same Stop than
  // a genuine later one, and a sibling's finalize is what drops a continuation's
  // writes outside the watermark and draws a second nudge for one turn's work.
  describe('the age guard on a pending attempt', () => {
    const pending = (attemptAgeMs?: number) =>
      entry({
        triageStatus: 'pending',
        untriagedEvent: true,
        turnCount: 99,
        ...(attemptAgeMs === undefined ? {} : { attemptAgeMs }),
      })

    it('withholds the finalize below the floor and grants it at or above', () => {
      // The matrix, exactly: [age, reason].
      const matrix: [number, string][] = [
        [0, 'pending-fresh'],
        [THRESHOLDS.minAttemptAgeMs - 1, 'pending-fresh'],
        [THRESHOLDS.minAttemptAgeMs, 'pending'],
        [THRESHOLDS.minAttemptAgeMs + 1, 'pending'],
        [SESSION_LEASE_MS, 'pending'],
      ]
      for (const [attemptAgeMs, reason] of matrix) {
        expect(pending(attemptAgeMs)).toEqual({ arm: false, reason })
      }
    })

    it('finalizes when the row carries no arm time at all', () => {
      // A row armed before `triage_armed_at` existed. Age unknown must fall back
      // to the pre-guard behavior, or those rows sit `pending` until the closer.
      expect(pending()).toEqual({ arm: false, reason: 'pending' })
    })

    it('reads a negative age as fresh', () => {
      // Clock skew between two app instances. "Armed in the future" is not
      // evidence that a whole model turn has passed, and withholding one
      // finalize is cheaper than authorizing one double nudge.
      expect(pending(-5_000)).toEqual({ arm: false, reason: 'pending-fresh' })
    })

    it('is EXEMPTED by a finalize-only delivery, at every age', () => {
      // A `stop_hook_active=true` Stop cannot inject, and the harness set the
      // flag because it already blocked on a previous Stop for this turn — so
      // this caller is the continuation of the attempt, not a sibling racing it.
      // Deferring it is what pushes a short turn's events into the NEXT turn's
      // cumulative watermark, where nothing can ever re-arm on them.
      for (const attemptAgeMs of [0, THRESHOLDS.minAttemptAgeMs - 1, -5_000]) {
        expect(
          entry({
            triageStatus: 'pending',
            untriagedEvent: true,
            attemptAgeMs,
            stopHookActive: true,
          }),
        ).toEqual({ arm: false, reason: 'pending' })
      }
    })

    it('guards an explicit stopHookActive=false exactly like an absent one', () => {
      // The delivery that can ARM and INJECT is `false` by definition, so this is
      // the case the #188 guard exists for. Both siblings of one delivery read
      // the same payload, which is why the exemption cannot be reached there.
      expect(pending(0)).toEqual(
        entry({
          triageStatus: 'pending',
          untriagedEvent: true,
          turnCount: 99,
          attemptAgeMs: 0,
          stopHookActive: false,
        }),
      )
    })

    it('changes nothing for any other status', () => {
      // The guard is scoped to `pending`. A fresh arm time left over on a row
      // that has since gone terminal must not re-decide the entry rule. The
      // re-arm cooldown also reads that age, so it is switched off here to
      // isolate the #188 guard; its own block below covers the overlap.
      const thresholds = { ...THRESHOLDS, rearmCooldownMs: 0 }
      for (const triageStatus of STATUSES) {
        if (triageStatus === 'pending') continue
        expect(entry({ triageStatus, untriagedEvent: true, attemptAgeMs: 0, thresholds })).toEqual(
          entry({ triageStatus, untriagedEvent: true, thresholds }),
        )
      }
    })
  })

  // The re-arm cooldown. Re-entry is "one nudge per turn that produced new
  // provenance", so a run that keeps writing was asked to debrief after nearly
  // every turn. Within the cooldown the signal is declined, not consumed.
  describe('the re-arm cooldown after an armed attempt', () => {
    const cooldown = THRESHOLDS.rearmCooldownMs

    it('declines a signalled re-entry inside the window and arms at its edge', () => {
      for (const triageStatus of ['idle', 'completed', 'expired'] as const) {
        const signalled = (attemptAgeMs: number) =>
          entry({ triageStatus, untriagedEvent: true, attemptAgeMs })
        expect(signalled(77_000)).toEqual({ arm: false, reason: 'cooldown' })
        expect(signalled(cooldown - 1)).toEqual({ arm: false, reason: 'cooldown' })
        expect(signalled(cooldown)).toEqual({ arm: true })
      }
    })

    it('covers a completed row a write flipped back to idle', () => {
      // The attaching write sets `completed` -> `idle`, so the status no longer
      // says the run was nudged. The age from `triage_armed_at` still does.
      expect(entry({ triageStatus: 'idle', turnCount: 99, attemptAgeMs: 60_000 })).toEqual({
        arm: false,
        reason: 'cooldown',
      })
    })

    it('never applies to a run that has not armed yet', () => {
      expect(entry({ triageStatus: 'idle', untriagedEvent: true })).toEqual({ arm: true })
    })

    it('wins over the debounce on an idle row with no substance', () => {
      // Both decline; the reason names the cooldown, which is checked first.
      expect(entry({ triageStatus: 'idle', attemptAgeMs: 60_000 })).toEqual({
        arm: false,
        reason: 'cooldown',
      })
    })

    it('reads a small negative age as inside the window', () => {
      // Clock skew: "armed in the future" defers the nudge, the safe direction.
      expect(
        entry({ triageStatus: 'completed', untriagedEvent: true, attemptAgeMs: -5_000 }),
      ).toEqual({ arm: false, reason: 'cooldown' })
    })

    it('ignores an age more negative than the whole window', () => {
      // A badly skewed arming clock is not evidence of a recent nudge, and
      // honouring it would silence the run for the skew plus the window.
      const signalled = (attemptAgeMs: number) =>
        entry({ triageStatus: 'completed', untriagedEvent: true, attemptAgeMs })
      expect(signalled(-cooldown + 1)).toEqual({ arm: false, reason: 'cooldown' })
      expect(signalled(-cooldown)).toEqual({ arm: true })
      expect(signalled(-3 * 60 * 60_000)).toEqual({ arm: true })
    })

    it('is switched off by a zero cooldown', () => {
      const thresholds = { ...THRESHOLDS, rearmCooldownMs: 0 }
      for (const attemptAgeMs of [-5_000, 0, 77_000]) {
        expect(
          entry({ triageStatus: 'completed', untriagedEvent: true, attemptAgeMs, thresholds }),
        ).toEqual({ arm: true })
      }
    })

    it('keeps the earlier declines ahead of it', () => {
      // A pending row is still the finalize path, and a run with no new signal
      // still says so, whatever the age.
      expect(
        entry({ triageStatus: 'pending', untriagedEvent: true, attemptAgeMs: 60_000 }),
      ).toEqual({ arm: false, reason: 'pending' })
      expect(entry({ triageStatus: 'completed', untriagedEvent: false, attemptAgeMs: 0 })).toEqual({
        arm: false,
        reason: 'no-signal',
      })
      // A dead or terminal run says so, never `cooldown`.
      expect(
        entry({ live: false, triageStatus: 'completed', untriagedEvent: true, attemptAgeMs: 0 }),
      ).toEqual({ arm: false, reason: 'not-live' })
      expect(entry({ triageStatus: 'overflowed', untriagedEvent: true, attemptAgeMs: 0 })).toEqual({
        arm: false,
        reason: 'terminal',
      })
    })
  })

  it('re-enters completed and expired ONLY on an untriaged provenance event', () => {
    for (const triageStatus of ['completed', 'expired'] as const) {
      expect(entry({ triageStatus, untriagedEvent: false, turnCount: 99, elapsedMs: 1e9 })).toEqual(
        { arm: false, reason: 'no-signal' },
      )
      expect(entry({ triageStatus, untriagedEvent: true })).toEqual({ arm: true })
    }
  })

  it('treats an expired run exactly like a completed one for ENTRY (the nag-loop rule)', () => {
    // `expired` is a zero-write continuation. Elapsed time alone must not
    // re-inject on it, or an unresponsive session is nagged every threshold
    // forever — "the numeric cap bounds within-turn continuations, not
    // cross-turn nags". It stays closer-eligible regardless; declining a NUDGE
    // is not declining a debrief.
    const loaded = { turnCount: 1000, elapsedMs: 30 * SESSION_LEASE_MS, untriagedEvent: false }
    expect(entry({ triageStatus: 'expired', ...loaded })).toEqual(
      entry({ triageStatus: 'completed', ...loaded }),
    )
  })

  it('is total: every status x signal pair has a decision', () => {
    for (const triageStatus of STATUSES) {
      for (const untriagedEvent of [false, true]) {
        const decision = entry({ triageStatus, untriagedEvent, turnCount: 99 })
        expect(typeof decision.arm).toBe('boolean')
        if (!decision.arm) expect(decision.reason).toBeTruthy()
      }
    }
  })
})

describe('the debounce (the condition is not optional; the thresholds are)', () => {
  it('does not fire on the first Stop of an idle session', () => {
    // "Arm 'briefed ids non-empty and never triaged' is true at turn 1 of almost
    // every session that has open commitments. Do not fire on first Stop."
    expect(entry({ triageStatus: 'idle', turnCount: 1, elapsedMs: 30_000 })).toEqual({
      arm: false,
      reason: 'debounce',
    })
  })

  it('arms on the turn count alone', () => {
    expect(entry({ turnCount: THRESHOLDS.minTurns })).toEqual({ arm: true })
    expect(entry({ turnCount: THRESHOLDS.minTurns - 1 })).toEqual({
      arm: false,
      reason: 'debounce',
    })
  })

  it('arms on elapsed time alone, for a long low-turn session', () => {
    expect(entry({ elapsedMs: THRESHOLDS.minElapsedMs })).toEqual({ arm: true })
    expect(entry({ elapsedMs: THRESHOLDS.minElapsedMs - 1 })).toEqual({
      arm: false,
      reason: 'debounce',
    })
  })

  it('arms on an untriaged provenance event alone', () => {
    // The third disjunct: "a provenance event that is not itself a prior-triage
    // write" — which is exactly an id outside `last_triaged_event_ids`.
    expect(entry({ untriagedEvent: true, turnCount: 0, elapsedMs: 0 })).toEqual({ arm: true })
  })

  it('treats a missing turn-count hint as zero rather than as satisfied', () => {
    // The hook may omit it; the other two disjuncts still apply. Reading an
    // absent hint as "no opinion, arm anyway" would defeat the debounce for
    // every harness that does not report turns.
    expect(entry({ turnCount: 0, elapsedMs: 0 })).toEqual({ arm: false, reason: 'debounce' })
  })
})

// ---------------------------------------------------------------------------
// 2. The statements: the attempt-id fence and the two watermarks
// ---------------------------------------------------------------------------

const row = (over: Record<string, unknown> = {}) => ({
  id: RUN,
  openedAt: new Date(NOW.getTime() - 60 * 60_000),
  closedAt: null,
  lastSeenAt: NOW,
  triageStatus: 'idle',
  triageAttemptId: null,
  triageArmedAt: null,
  triageAttemptLog: [],
  lastTriagedEventIds: [],
  ...over,
})

/**
 * Fake tenant tx replaying one row per SELECT and recording every UPDATE's `set`
 * values and `where` predicate.
 *
 * `updateRows` scripts what each UPDATE ... RETURNING gives back, which is how a
 * test makes the attempt-id predicate REJECT: zero rows returned is exactly what
 * Postgres does when the fence does not match.
 */
function makeTx(
  reads: (Record<string, unknown> | undefined)[],
  updateRows: unknown[][] = [[{ id: RUN }]],
) {
  const updates: { values: Record<string, unknown>; where: unknown }[] = []
  const readQueue = [...reads]
  const updateQueue = [...updateRows]
  const rowLocks: boolean[] = []
  const read = async (rowLocked: boolean) => {
    rowLocks.push(rowLocked)
    const next = readQueue.shift()
    return next === undefined ? [] : [next]
  }
  const tx = {
    select: () => ({
      from: () => ({
        where: () => ({
          for: (strength: string) => read(strength === 'update'),
          limit: () => read(false),
        }),
      }),
    }),
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: (where: unknown) => {
          const settle = async () => {
            updates.push({ values, where })
            return updateQueue.shift() ?? []
          }
          return {
            returning: settle,
            // A drizzle update IS a thenable: `begin` awaits it directly while
            // `complete` chains `.returning()`. The fake must be both.
            // biome-ignore lint/suspicious/noThenProperty: mirrors drizzle's thenable update builder
            then: (onOk: (rows: unknown) => unknown, onErr?: (err: unknown) => unknown) =>
              settle().then(onOk, onErr),
          }
        },
      }),
    }),
  }
  return { tx: tx as unknown as Parameters<typeof beginSessionTriage>[0], updates, rowLocks }
}

/** Flatten a drizzle SQL template to its literal text plus bound params. */
function sqlText(value: unknown): string {
  const chunks = (value as { queryChunks?: unknown[] } | undefined)?.queryChunks
  if (!Array.isArray(chunks)) return ''
  return chunks
    .map((chunk) => {
      if (typeof chunk === 'string') return chunk
      const inner = (chunk as { value?: unknown }).value
      if (Array.isArray(inner)) return inner.map(sqlText).join('')
      if (typeof inner === 'string') return inner
      const name = (chunk as { name?: unknown }).name
      if (typeof name === 'string') return name
      return sqlText(chunk)
    })
    .join('')
}

const begin = (tx: Parameters<typeof beginSessionTriage>[0], turnCount = 99) =>
  beginSessionTriage(tx, USER, KEY, {
    attemptId: ATTEMPT,
    turnCount,
    thresholds: THRESHOLDS,
    now: NOW,
  })

const complete = (tx: Parameters<typeof beginSessionTriage>[0], attemptId = ATTEMPT) =>
  completeSessionTriage(tx, USER, KEY, { attemptId, now: NOW })

/** One page of events, terminal. */
const page = (ids: string[], truncated = false) => ({
  items: ids.map((id) => ({ id })),
  nextCursor: undefined,
  truncated,
})

beforeEach(() => {
  eventPages = []
  listSessionEvents.mockClear()
})

describe('beginSessionTriage', () => {
  it('404s a natural key this tenant owns no row for', async () => {
    // Stop deliberately never CREATES the row: reporting "not armed" for a
    // session that was never opened would hide a broken SessionStart.
    const { tx } = makeTx([undefined])
    await expect(begin(tx)).rejects.toBeInstanceOf(AgentSessionNotFoundError)
  })

  it('reads the row FOR UPDATE before deciding anything', async () => {
    // The decision and the write it justifies must observe the same row version;
    // the row lock is what replaces the epoch fence on this live-row path.
    eventPages = [page([])]
    const { tx, rowLocks } = makeTx([row()])
    await begin(tx)
    expect(rowLocks[0]).toBe(true)
  })

  it('arms: stamps pending, the attempt token and the BEGIN watermark', async () => {
    // The begin stamp is what makes `since_begin` a set difference at complete.
    eventPages = [page(['e1', 'e2'])]
    const { tx, updates } = makeTx([row()])

    await expect(begin(tx)).resolves.toEqual({
      sessionRunId: RUN,
      armed: true,
      attemptId: ATTEMPT,
      triageStatus: 'pending',
    })
    expect(updates).toHaveLength(1)
    // `triageAttemptCount` is a SQL increment, not a literal — assert its text
    // separately so the rest of the SET stays an exact match.
    const { triageAttemptCount, ...values } = updates[0]?.values ?? {}
    expect(sqlText(triageAttemptCount)).toContain('triage_attempt_count')
    expect(values).toEqual({
      triageStatus: 'pending',
      triageAttemptId: ATTEMPT,
      // With no `armNow` injected the stamp falls back to `now`, so the arm time
      // stays deterministic for the rest of the matrix.
      triageArmedAt: NOW,
      lastTriagedEventIds: ['e1', 'e2'],
      // The nudge history (issue #203): one entry per armed attempt, dated with
      // the SAME instant as `triage_armed_at`.
      triageAttemptLog: [{ attemptId: ATTEMPT, armedAt: NOW.toISOString() }],
    })
  })

  it('appends the log entry AFTER existing attempts, dated with the arm-time clock', async () => {
    const armedAt = new Date(NOW.getTime() + 5_000)
    const prior = { attemptId: OTHER_ATTEMPT, armedAt: '2026-08-23T11:00:00.000Z' }
    eventPages = [page(['e1'])]
    // Second read: the untriaged-event probe — an `expired` row re-enters only
    // on real new signal.
    const { tx, updates } = makeTx([
      row({ triageStatus: 'expired', triageAttemptLog: [prior] }),
      { id: RUN },
    ])

    await beginSessionTriage(tx, USER, KEY, {
      attemptId: ATTEMPT,
      turnCount: 99,
      thresholds: THRESHOLDS,
      now: NOW,
      armNow: () => armedAt,
    })

    expect(updates[0]?.values.triageAttemptLog).toEqual([
      prior,
      { attemptId: ATTEMPT, armedAt: armedAt.toISOString() },
    ])
  })

  it('stamps the arm time read AT THE ARM, not at the request boundary', async () => {
    // `now` is taken before the transaction, the row lock and the listing. On a
    // slow begin the difference is real, and stamping the older value would
    // publish an attempt that is already partly aged — enough, under a low
    // `minAttemptAgeMs`, for the next begin to hand out the token and recreate
    // the #188 race. The stamp must be the clock at the UPDATE.
    const armedAt = new Date(NOW.getTime() + 5_000)
    eventPages = [page(['e1'])]
    const { tx, updates } = makeTx([row()])

    await beginSessionTriage(tx, USER, KEY, {
      attemptId: ATTEMPT,
      turnCount: 99,
      thresholds: THRESHOLDS,
      now: NOW,
      armNow: () => armedAt,
    })

    expect(updates[0]?.values).toMatchObject({ triageArmedAt: armedAt })
    // And the decision still reads `now`: the late clock must not leak into the
    // liveness or debounce arithmetic.
    expect(updates[0]?.values).toMatchObject({ triageStatus: 'pending' })
  })

  it('does not list events at all when it declines', async () => {
    // The common Stop. A decline must not pay for a bounded listing of the run.
    const { tx, updates } = makeTx([row({ triageStatus: 'completed' })])

    await expect(begin(tx)).resolves.toMatchObject({ armed: false, reason: 'no-signal' })
    expect(listSessionEvents).not.toHaveBeenCalled()
    expect(updates).toHaveLength(0)
  })

  it('hands back the in-flight attempt on a pending row, without re-arming', async () => {
    const armedAt = new Date(NOW.getTime() - THRESHOLDS.minAttemptAgeMs)
    const { tx, updates } = makeTx([
      row({ triageStatus: 'pending', triageAttemptId: OTHER_ATTEMPT, triageArmedAt: armedAt }),
    ])

    await expect(begin(tx)).resolves.toEqual({
      sessionRunId: RUN,
      armed: false,
      attemptId: OTHER_ATTEMPT,
      triageStatus: 'pending',
      reason: 'pending',
    })
    // Idempotent by construction: no second attempt id is minted and no write
    // happens, so a duplicate Stop delivery cannot double-inject.
    expect(updates).toHaveLength(0)
  })

  it('WITHHOLDS the attempt id when the pending attempt is younger than the floor', async () => {
    // The sibling-process race (issue #188). Withholding the token IS the guard:
    // the hook cannot finalize an attempt it was never handed, and it holds no
    // threshold of its own to reason about.
    const { tx, updates } = makeTx([
      row({
        triageStatus: 'pending',
        triageAttemptId: OTHER_ATTEMPT,
        triageArmedAt: new Date(NOW.getTime() - 1),
      }),
    ])

    await expect(begin(tx)).resolves.toEqual({
      sessionRunId: RUN,
      armed: false,
      triageStatus: 'pending',
      reason: 'pending-fresh',
    })
    expect(updates).toHaveLength(0)
  })

  it('still publishes the attempt id for a pending row with no arm time', async () => {
    // Rows armed before the column existed. They must keep finalizing, or the
    // upgrade strands every in-flight attempt until the closer sweeps it.
    const { tx } = makeTx([row({ triageStatus: 'pending', triageAttemptId: OTHER_ATTEMPT })])

    await expect(begin(tx)).resolves.toMatchObject({
      attemptId: OTHER_ATTEMPT,
      reason: 'pending',
    })
  })

  it('bounds the attempt log by dropping the OLDEST entry; the count column still increments', async () => {
    // The cap protects the row, and `triage_attempt_count` (a SQL increment,
    // asserted in the exact-match arm test above) is what keeps the trim
    // detectable to the triage-attempts read.
    const full = Array.from({ length: MAX_TRIAGE_ATTEMPT_LOG }, (_, i) => ({
      attemptId: `old-${i}`,
      armedAt: '2026-08-23T10:00:00.000Z',
    }))
    eventPages = [page(['e1'])]
    const { tx, updates } = makeTx([row({ triageAttemptLog: full })])

    await begin(tx)

    const log = updates[0]?.values.triageAttemptLog as { attemptId: string }[]
    expect(log).toHaveLength(MAX_TRIAGE_ATTEMPT_LOG)
    expect(log[0]?.attemptId).toBe('old-1')
    expect(log[log.length - 1]?.attemptId).toBe(ATTEMPT)
  })

  it('stamps a run past the per-run ceiling as terminally overflowed', async () => {
    // Declining WITHOUT stamping would re-list the whole ceiling on every later
    // Stop — the signal is present, so the debounce cannot stop it. The terminal
    // stamp is what converges. The partial watermark is NOT written: marking 500
    // never-triaged ids as triaged would be a lie the closer then trusts.
    eventPages = [page(['e1'], true)]
    const { tx, updates } = makeTx([row()])

    await expect(begin(tx)).resolves.toEqual({
      sessionRunId: RUN,
      armed: false,
      triageStatus: 'overflowed',
      reason: 'overflowed',
    })
    expect(updates[0]?.values).toEqual({ triageStatus: 'overflowed' })
  })

  it('walks every page of the run before stamping the begin watermark', async () => {
    eventPages = [{ items: [{ id: 'e1' }], nextCursor: 'e1', truncated: false }, page(['e2', 'e3'])]
    const { tx, updates } = makeTx([row()])

    await begin(tx)

    expect(listSessionEvents).toHaveBeenCalledTimes(2)
    expect(updates[0]?.values.lastTriagedEventIds).toEqual(['e1', 'e2', 'e3'])
  })
})

describe('completeSessionTriage', () => {
  it('completes when the continuation produced provenance, with a CUMULATIVE watermark', async () => {
    // Begin stamped {e1}; the continuation wrote e2. `since_begin` is {e2}, so
    // the outcome is `completed` — but the watermark is {e1, e2}, the full
    // visible set. Storing only the since-begin slice would re-arm immediately
    // on e1, the very event that armed the debounce.
    eventPages = [page(['e1', 'e2'])]
    const { tx, updates } = makeTx([
      row({ triageStatus: 'pending', triageAttemptId: ATTEMPT, lastTriagedEventIds: ['e1'] }),
    ])

    await expect(complete(tx)).resolves.toEqual({
      sessionRunId: RUN,
      triageStatus: 'completed',
      eventCount: 2,
      sinceBeginCount: 1,
      truncated: false,
    })
    expect(updates[0]?.values).toEqual({
      triageStatus: 'completed',
      lastTriagedEventIds: ['e1', 'e2'],
      // The row's log was empty, so the finalize maps over nothing — the write
      // is still present and still an array, never dropped or invented.
      triageAttemptLog: [],
      // The other durable terminal write-back resets the closer backoff too
      // (issue #184 audit F4) — same rule as `finishSessionTriage`.
      closerFailureCount: 0,
      closerNextAttemptAt: null,
    })
  })

  it('a defensive complete clears the arm stamp; the ordinary one above leaves it', async () => {
    // Issue #461: a nudge nobody saw must not start the re-arm cooldown.
    eventPages = [page(['e1'])]
    const { tx, updates } = makeTx([
      row({ triageStatus: 'pending', triageAttemptId: ATTEMPT, triageArmedAt: NOW }),
    ])

    await completeSessionTriage(tx, USER, KEY, { attemptId: ATTEMPT, now: NOW, defensive: true })
    expect(updates[0]?.values).toMatchObject({ triageStatus: 'expired', triageArmedAt: null })
  })

  it("stamps finalizedAt and the outcome onto THIS attempt's log entry, leaving others alone", async () => {
    // The nudge-history read (issue #203): expired vs completed is the
    // ignore-rate split, so the outcome must land on the entry the arm wrote —
    // and only on that one.
    const mine = { attemptId: ATTEMPT, armedAt: '2026-08-23T11:59:00.000Z' }
    const foreign = {
      attemptId: OTHER_ATTEMPT,
      armedAt: '2026-08-23T11:00:00.000Z',
      finalizedAt: '2026-08-23T11:01:00.000Z',
      outcome: 'expired',
    }
    eventPages = [page(['e1', 'e2'])]
    const { tx, updates } = makeTx([
      row({
        triageStatus: 'pending',
        triageAttemptId: ATTEMPT,
        lastTriagedEventIds: ['e1'],
        triageAttemptLog: [foreign, mine],
      }),
    ])

    await expect(complete(tx)).resolves.toMatchObject({ triageStatus: 'completed' })
    expect(updates[0]?.values.triageAttemptLog).toEqual([
      foreign,
      { ...mine, finalizedAt: NOW.toISOString(), outcome: 'completed' },
    ])
  })

  it("stamps a zero-write continuation's entry as expired", async () => {
    const mine = { attemptId: ATTEMPT, armedAt: '2026-08-23T11:59:00.000Z' }
    eventPages = [page(['e1'])]
    const { tx, updates } = makeTx([
      row({
        triageStatus: 'pending',
        triageAttemptId: ATTEMPT,
        lastTriagedEventIds: ['e1'],
        triageAttemptLog: [mine],
      }),
    ])

    await expect(complete(tx)).resolves.toMatchObject({ triageStatus: 'expired' })
    expect(updates[0]?.values.triageAttemptLog).toEqual([
      { ...mine, finalizedAt: NOW.toISOString(), outcome: 'expired' },
    ])
  })

  it('EXPIRES a zero-write continuation, so the closer still runs', async () => {
    // Nothing new since begin. `expired` is closer-eligible; `completed` would
    // let the run go untriaged forever on the strength of a nudge that failed.
    eventPages = [page(['e1'])]
    const { tx, updates } = makeTx([
      row({ triageStatus: 'pending', triageAttemptId: ATTEMPT, lastTriagedEventIds: ['e1'] }),
    ])

    await expect(complete(tx)).resolves.toMatchObject({
      triageStatus: 'expired',
      sinceBeginCount: 0,
    })
    // The watermark is still refreshed to the full visible set.
    expect(updates[0]?.values.lastTriagedEventIds).toEqual(['e1'])
  })

  it('detects a since-begin write that carries an EARLIER uuidv7 than the watermark', async () => {
    // The race the page names: "a late-committing write can hold an earlier
    // uuidv7 (assigned at insert, visible after complete)". Set MEMBERSHIP
    // catches it; "ids greater than the last one" would not, and would report a
    // zero-write continuation that in fact wrote.
    eventPages = [page(['e0', 'e5'])]
    const { tx } = makeTx([
      row({ triageStatus: 'pending', triageAttemptId: ATTEMPT, lastTriagedEventIds: ['e5'] }),
    ])

    await expect(complete(tx)).resolves.toMatchObject({
      triageStatus: 'completed',
      sinceBeginCount: 1,
    })
  })

  it('stamps overflowed when the run passed the ceiling', async () => {
    eventPages = [page(['e1', 'e2'], true)]
    const { tx, updates } = makeTx([
      row({ triageStatus: 'pending', triageAttemptId: ATTEMPT, lastTriagedEventIds: [] }),
    ])

    await expect(complete(tx)).resolves.toMatchObject({
      triageStatus: 'overflowed',
      truncated: true,
    })
    expect(updates[0]?.values.triageStatus).toBe('overflowed')
  })

  it('rejects a stale attempt id — a crashed hook or a closer that re-claimed', async () => {
    // Boundary case (a): the lease expired mid-handshake, the sweep closed the
    // row, and the closer's CAS replaced the attempt token with its own. The
    // late complete must not clobber the newer attempt's verdict.
    const { tx, updates } = makeTx([
      row({ triageStatus: 'pending', triageAttemptId: OTHER_ATTEMPT }),
    ])

    await expect(complete(tx)).rejects.toBeInstanceOf(AgentSessionTriageConflictError)
    expect(updates).toHaveLength(0)
    expect(listSessionEvents).not.toHaveBeenCalled()
  })

  it('rejects a REPEAT complete of the same attempt', async () => {
    // The status leg of the fence. Without it the second call would recompute
    // `since_begin` as empty and demote a `completed` run to `expired`.
    for (const triageStatus of ['completed', 'expired', 'overflowed', 'idle'] as const) {
      const { tx, updates } = makeTx([row({ triageStatus, triageAttemptId: ATTEMPT })])
      await expect(complete(tx)).rejects.toBeInstanceOf(AgentSessionTriageConflictError)
      expect(updates).toHaveLength(0)
    }
  })

  it('409s the LOSER of two concurrent finalize deliveries', async () => {
    // What makes the `stopHookActive` exemption safe. Two finalize-only Stops
    // for one turn both clear the age guard and both receive the SAME token, so
    // both call complete. The row lock serializes them: the winner stamps the
    // outcome, and the loser — re-reading after the lock is released — finds a
    // status that is no longer `pending` and conflicts instead of recomputing
    // `since_begin` as empty and demoting the run to `expired`. Neither may
    // inject, so the cap is untouched either way.
    eventPages = [page(['e1'])]
    const winner = makeTx([
      row({ triageStatus: 'pending', triageAttemptId: ATTEMPT, lastTriagedEventIds: [] }),
    ])
    await expect(complete(winner.tx)).resolves.toMatchObject({ triageStatus: 'completed' })

    const loser = makeTx([row({ triageStatus: 'completed', triageAttemptId: ATTEMPT })])
    await expect(complete(loser.tx)).rejects.toBeInstanceOf(AgentSessionTriageConflictError)
    expect(loser.updates).toHaveLength(0)
  })

  it('re-asserts BOTH fence legs in the UPDATE, not only in the read', async () => {
    // The row lock already makes the in-code check sufficient; the predicate is
    // the durable statement of intent that survives a refactor which drops it.
    eventPages = [page(['e1'])]
    const { tx, updates } = makeTx([
      row({ triageStatus: 'pending', triageAttemptId: ATTEMPT, lastTriagedEventIds: [] }),
    ])

    await complete(tx)

    const where = sqlText(updates[0]?.where)
    expect(where).toContain('triage_attempt_id')
    expect(where).toContain(ATTEMPT)
    expect(where).toContain('triage_status')
    // (c): the epoch is deliberately NOT part of the handshake predicate — Stop
    // does not carry one, and the row lock already covers the same window.
    expect(where).not.toContain('activation_epoch')
  })

  it('reports a fence lost between the read and the UPDATE as a conflict', async () => {
    // Belt to the row lock's braces: zero rows back from a guarded UPDATE is
    // exactly what Postgres returns when a predicate stops matching.
    eventPages = [page(['e1'])]
    const { tx } = makeTx(
      [row({ triageStatus: 'pending', triageAttemptId: ATTEMPT, lastTriagedEventIds: [] })],
      [[]],
    )

    await expect(complete(tx)).rejects.toBeInstanceOf(AgentSessionTriageConflictError)
  })

  it('404s a natural key this tenant owns no row for', async () => {
    const { tx } = makeTx([undefined])
    await expect(complete(tx)).rejects.toBeInstanceOf(AgentSessionNotFoundError)
  })

  it('absorbs on a row that closed between begin and complete', async () => {
    // Not guarded on liveness: the attempt id, not the lease, says whether this
    // caller still speaks for the attempt. Refusing would strand the row
    // `pending` for no benefit.
    eventPages = [page(['e1', 'e2'])]
    const { tx } = makeTx([
      row({
        triageStatus: 'pending',
        triageAttemptId: ATTEMPT,
        lastTriagedEventIds: ['e1'],
        closedAt: NOW,
      }),
    ])

    await expect(complete(tx)).resolves.toMatchObject({ triageStatus: 'completed' })
  })

  it('never clears last_message_excerpt — only the closer durably consumes it', async () => {
    eventPages = [page(['e1'])]
    const { tx, updates } = makeTx([
      row({ triageStatus: 'pending', triageAttemptId: ATTEMPT, lastTriagedEventIds: [] }),
    ])

    await complete(tx)

    expect(updates[0]?.values).not.toHaveProperty('lastMessageExcerpt')
    // Nor does it refresh the lease: bookkeeping is not a liveness statement.
    expect(updates[0]?.values).not.toHaveProperty('lastSeenAt')
    expect(updates[0]?.values).not.toHaveProperty('activationEpoch')
  })
})
