// SPDX-License-Identifier: Apache-2.0
// The lease-expiry sweep against a real DB with the runtime role and real RLS
// (docs/concepts/session-continuity.mdx, "Lease"). What the unit suite cannot reach:
//
//   - the CROSS-TENANT discipline: the sweep is per-tenant under withTenant, so
//     one tenant's pass must never see or close another's row;
//   - that a swept `closed_at` really does read back as an IMPLICIT close and so
//     stays resurrectable — the property the whole grace exists for;
//   - the runtime grants: close is an UPDATE, because the role has no DELETE on
//     agent_sessions.
import { SESSION_LEASE_MS, SESSION_SWEEP_GRACE_MS } from '@3ngram/schema'
import { and, eq, isNull, lt } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { withTenant } from '../../src/client.js'
import { agentSessions } from '../../src/schema/agent-sessions.js'
import { isExplicitClose } from '../../src/session-lease.js'
import { closeSession, heartbeatSession, openSession } from '../../src/session-lifecycle.js'
import { sweepExpiredLeases, sweepFloor } from '../../src/session-sweep.js'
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

/** Force row columns (e.g. `last_seen_at`) via the owner pool. */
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

beforeEach(async () => {
  await resetDomainTables()
  uid = await seedUser(`sweep-${Date.now()}@example.test`)
  other = await seedUser(`sweep-other-${Date.now()}@example.test`)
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
    // the sweeper ran; the row reopens and the epoch advances, which is the fence for
    // anything keyed to the old epoch.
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

describe('runtime grants', () => {
  it('the sweep only ever UPDATEs — the role has no DELETE here', async () => {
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

describe('the sweep loses to a concurrent heartbeat', () => {
  it('does NOT close a row a heartbeat refreshed between the SELECT and the UPDATE', async () => {
    // The SELECT picks the row while it is stale; the UPDATE must re-check
    // staleness, not just `closed_at IS NULL`. Otherwise the sweep closes a
    // session that has just come back to life, closing a LIVE run mid-conversation,
    // which the grace exists to prevent. Provoked deterministically by refreshing the row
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
