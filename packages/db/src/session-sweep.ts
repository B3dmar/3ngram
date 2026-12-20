// SPDX-License-Identifier: Apache-2.0
// The lease-expiry sweep (docs/concepts/session-continuity.mdx, "Lease").
//
// SQL ONLY, one tenant at a time. Every function here takes the caller's
// `TenantTx`, so RLS scopes it (hard rule 3); the CROSS-TENANT fan-out is
// core's, over `listTenantIds()`. There is no privileged handle in this file and
// there must never be one: `agent_sessions` is user-owned with FORCE RLS, so an
// admin-handle scan would return zero rows by design.
//
// INVARIANT. A SWEPT CLOSE IS AN IMPLICIT CLOSE. `isExplicitClose`
// (session-lease.ts) identifies a SessionEnd close forever by `closed_at <=
// last_seen_at + lease`. {@link sweepExpiredLeases} only ever stamps rows whose
// `last_seen_at < now - lease - grace`, so the stamped `closed_at = now`
// satisfies `now > last_seen_at + lease` - strictly outside the window, so the
// row reads as IMPLICIT and stays resurrectable by a later heartbeat or resume.
// Sweeper timing must not change attribution; this is where that is enforced.
//
// This file used to also hold the session closer's claim/complete statements
// (issue #673 removed the closer).
import { SESSION_LEASE_MS, SESSION_SWEEP_GRACE_MS } from '@3ngram/schema'
import { and, eq, inArray, isNull, lt } from 'drizzle-orm'
import type { TenantTx } from './client.js'
import { agentSessions } from './schema/agent-sessions.js'

/** One row the sweep implicitly closed. */
export interface SweptSession {
  sessionRunId: string
  /** The epoch the row was closed at. */
  activationEpoch: number
}

/**
 * The instant a row must have gone quiet before the sweep may close it: one
 * lease plus the grace. Exported so the classification math is testable without
 * a database — the boundary case (`exactly lease + grace` is NOT yet swept) is
 * the one a reader gets wrong.
 */
export function sweepFloor(now: Date): Date {
  return new Date(now.getTime() - SESSION_LEASE_MS - SESSION_SWEEP_GRACE_MS)
}

/**
 * Stamp an implicit `closed_at` on every open row of this tenant that has been
 * quiet for lease + grace, newest-first, bounded by `limit`. Returns the rows it
 * closed, with the epoch each was closed at.
 *
 * This is the FIRST writer of implicit closes in the codebase. Until now
 * "implicitly closed" was only ever evaluated on read/write (session-lease.ts);
 * nothing stamped the column. See invariant 1 in the module header for why the
 * grace is what keeps the stamp classifiable as implicit.
 *
 * `closed_at IS NULL` is repeated in the WHERE even though the sweep floor
 * already implies quiet: it is what makes the statement idempotent under a
 * concurrent explicit close, and it is the predicate of `agent_sessions_lease_idx`,
 * so the scan stays on that partial index.
 */
export async function sweepExpiredLeases(
  tx: TenantTx,
  userId: string,
  now: Date,
  limit: number,
): Promise<SweptSession[]> {
  const stale = await tx
    .select({ id: agentSessions.id })
    .from(agentSessions)
    .where(
      and(
        eq(agentSessions.userId, userId),
        isNull(agentSessions.closedAt),
        lt(agentSessions.lastSeenAt, sweepFloor(now)),
      ),
    )
    .orderBy(agentSessions.lastSeenAt)
    .limit(limit)
  if (stale.length === 0) return []

  // Re-assert BOTH predicates in the UPDATE, not just the SELECT. Under READ
  // COMMITTED, Postgres re-evaluates the qual against the new row version, so
  // repeating them is what makes a concurrent writer WIN the race:
  //
  //   - `closed_at IS NULL`: an explicit SessionEnd close can commit in the gap,
  //     and re-stamping would move `closed_at` past the explicit-close window,
  //     silently reclassifying a close the tenant made deliberately.
  //   - `last_seen_at < sweepFloor`: a HEARTBEAT can commit in the gap. Without
  //     this the sweep would close a session that just came back to life — and
  //     then enqueue it for an LLM-driven resolve pass against a live run, which
  //     is exactly the mid-conversation debrief the grace exists to prevent.
  //
  // A row that loses either check simply returns no row and is skipped this
  // pass, which is correct: it is no longer stale.
  const closed = await tx
    .update(agentSessions)
    .set({ closedAt: now })
    .where(
      and(
        eq(agentSessions.userId, userId),
        isNull(agentSessions.closedAt),
        lt(agentSessions.lastSeenAt, sweepFloor(now)),
        inArray(
          agentSessions.id,
          stale.map((row) => row.id),
        ),
      ),
    )
    .returning({ id: agentSessions.id, activationEpoch: agentSessions.activationEpoch })
  return closed.map((row) => ({ sessionRunId: row.id, activationEpoch: row.activationEpoch }))
}
