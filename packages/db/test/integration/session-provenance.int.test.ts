// SPDX-License-Identifier: Apache-2.0
// Native write-time session provenance (docs/concepts/session-continuity.mdx).
// Runtime role, real RLS. Import never calls this path.
import { SESSION_LEASE_MS, SESSION_SWEEP_GRACE_MS } from '@3ngram/schema'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { withTenant } from '../../src/client.js'
import { writeMemory } from '../../src/memory-write.js'
import { UnknownSessionRunError } from '../../src/session-provenance.js'
import { sweepExpiredLeases } from '../../src/session-sweep.js'
import { closePools, ownerPool, resetDomainTables, seedUser } from './helpers.js'

const RUN_A = '01890b6e-0000-7000-8000-0000000000aa'
const RUN_B = '01890b6e-0000-7000-8000-0000000000bb'
const NOW = new Date('2026-08-21T12:00:00.000Z')

let uid: string
let hashCounter = 0
const nextHash = () => `sess-prov-${Date.now()}-${hashCounter++}`

function memoryInput(userId: string, extras: Record<string, unknown> = {}) {
  return {
    userId,
    memoryType: 'note',
    topic: 'session-provenance',
    content: `body-${nextHash()}`,
    scope: 'work',
    project: '3ngram',
    tags: [] as string[],
    contentHash: nextHash(),
    actorKind: 'user_api' as const,
    now: NOW,
    ...extras,
  }
}

async function seedSession(opts: {
  userId: string
  id: string
  sessionId: string
  agent?: string
  project: string | null
  lastSeenAt: Date
  closedAt: Date | null
}): Promise<void> {
  await ownerPool.query(
    `INSERT INTO agent_sessions
       (id, user_id, agent, session_id, source, project, selector, last_seen_at, closed_at, activation_epoch)
     VALUES ($1, $2, $3, $4, 'startup', $5, '{"kind":"all"}'::jsonb, $6, $7, 1)`,
    [
      opts.id,
      opts.userId,
      opts.agent ?? 'codex',
      opts.sessionId,
      opts.project,
      opts.lastSeenAt,
      opts.closedAt,
    ],
  )
}

async function sessionRow(id: string) {
  const r = await ownerPool.query('SELECT * FROM agent_sessions WHERE id = $1', [id])
  return r.rows[0]
}

async function eventPayload(memoryId: string): Promise<unknown> {
  const r = await ownerPool.query(
    `SELECT payload FROM memory_events WHERE memory_id = $1 AND event_kind = 'create'`,
    [memoryId],
  )
  return r.rows[0]?.payload ?? null
}

beforeAll(async () => {
  await resetDomainTables()
  uid = await seedUser('sess-prov@test.local')
}, 120_000)

beforeEach(async () => {
  await resetDomainTables()
  uid = await seedUser('sess-prov@test.local')
})

afterAll(async () => {
  await resetDomainTables()
  await closePools()
})

describe('writeMemory session provenance', () => {
  it('stamps payload.sessionRunId when the caller passes a live owned run', async () => {
    await seedSession({
      userId: uid,
      id: RUN_A,
      sessionId: 'live',
      project: '3ngram',
      lastSeenAt: NOW,
      closedAt: null,
    })
    const written = await writeMemory(memoryInput(uid, { sessionRunId: RUN_A }))
    expect(await eventPayload(written.id)).toEqual({ sessionRunId: RUN_A })
  })

  it('fails the write when the run id is not this tenant', async () => {
    await expect(writeMemory(memoryInput(uid, { sessionRunId: RUN_B }))).rejects.toBeInstanceOf(
      UnknownSessionRunError,
    )
  })

  it('stamps payload and refreshes last_seen_at on a live attach', async () => {
    const seen = new Date(NOW.getTime() - 60_000)
    await seedSession({
      userId: uid,
      id: RUN_A,
      sessionId: 'live-hb',
      project: '3ngram',
      lastSeenAt: seen,
      closedAt: null,
    })
    const written = await writeMemory(memoryInput(uid, { sessionRunId: RUN_A }))
    expect(await eventPayload(written.id)).toEqual({ sessionRunId: RUN_A })
    const row = await ownerPool.query(
      'SELECT last_seen_at, activation_epoch FROM agent_sessions WHERE id = $1',
      [RUN_A],
    )
    expect(row.rows[0].last_seen_at.toISOString()).toBe(NOW.toISOString())
    expect(row.rows[0].activation_epoch).toBe(1)
  })

  it('succeeds unattributed on an explicitly closed live-lease row', async () => {
    await seedSession({
      userId: uid,
      id: RUN_A,
      sessionId: 'ended',
      project: '3ngram',
      lastSeenAt: NOW,
      closedAt: NOW,
    })
    const written = await writeMemory(memoryInput(uid, { sessionRunId: RUN_A }))
    expect(await eventPayload(written.id)).toBeNull()
  })

  it('resurrects a stale-lease row then attaches', async () => {
    const stale = new Date(NOW.getTime() - SESSION_LEASE_MS - 60_000)
    await seedSession({
      userId: uid,
      id: RUN_A,
      sessionId: 'stale',
      project: '3ngram',
      lastSeenAt: stale,
      closedAt: null,
    })
    const written = await writeMemory(memoryInput(uid, { sessionRunId: RUN_A }))
    expect(await eventPayload(written.id)).toEqual({ sessionRunId: RUN_A })
    const row = await ownerPool.query(
      'SELECT closed_at, activation_epoch FROM agent_sessions WHERE id = $1',
      [RUN_A],
    )
    expect(row.rows[0].closed_at).toBeNull()
    expect(row.rows[0].activation_epoch).toBe(2)
  })

  it('does not resurrect an explicit close after the lease has expired', async () => {
    const closeAt = NOW
    const writeAt = new Date(NOW.getTime() + SESSION_LEASE_MS + 60_000)
    await seedSession({
      userId: uid,
      id: RUN_A,
      sessionId: 'ended-stale',
      project: '3ngram',
      lastSeenAt: closeAt,
      closedAt: closeAt,
    })
    const written = await writeMemory(memoryInput(uid, { sessionRunId: RUN_A, now: writeAt }))
    expect(await eventPayload(written.id)).toBeNull()
    const row = await ownerPool.query(
      'SELECT closed_at, activation_epoch FROM agent_sessions WHERE id = $1',
      [RUN_A],
    )
    expect(row.rows[0].closed_at).not.toBeNull()
    expect(row.rows[0].activation_epoch).toBe(1)
  })

  it('stamps only the bound run when two runs are open across harnesses', async () => {
    const seenA = new Date(NOW.getTime() - 60_000)
    const seenB = new Date(NOW.getTime() - 90_000)
    await seedSession({
      userId: uid,
      id: RUN_A,
      sessionId: 'claude-live',
      agent: 'claude-code',
      project: '3ngram',
      lastSeenAt: seenA,
      closedAt: null,
    })
    await seedSession({
      userId: uid,
      id: RUN_B,
      sessionId: 'codex-live',
      agent: 'codex',
      project: '3ngram',
      lastSeenAt: seenB,
      closedAt: null,
    })
    const beforeB = await sessionRow(RUN_B)
    const written = await writeMemory(memoryInput(uid, { sessionRunId: RUN_A }))
    expect(await eventPayload(written.id)).toEqual({ sessionRunId: RUN_A })
    expect((await sessionRow(RUN_A)).last_seen_at.toISOString()).toBe(NOW.toISOString())
    expect(await sessionRow(RUN_B)).toEqual(beforeB)
  })

  it('omitted and null sessionRunId leave the sole open run untouched and do not delay sweep', async () => {
    const seen = new Date(NOW.getTime() - 60_000)
    await seedSession({
      userId: uid,
      id: RUN_A,
      sessionId: 'only-foreground',
      agent: 'claude-code',
      project: '3ngram',
      lastSeenAt: seen,
      closedAt: null,
    })
    const before = await sessionRow(RUN_A)
    const omitted = await writeMemory(memoryInput(uid))
    const explicitNull = await writeMemory(memoryInput(uid, { sessionRunId: null }))

    expect(await eventPayload(omitted.id)).toBeNull()
    expect(await eventPayload(explicitNull.id)).toBeNull()
    expect(await sessionRow(RUN_A)).toEqual(before)

    const sweepAt = new Date(seen.getTime() + SESSION_LEASE_MS + SESSION_SWEEP_GRACE_MS + 1_000)
    const swept = await withTenant(uid, (tx) => sweepExpiredLeases(tx, uid, sweepAt, 10))
    expect(swept.map((s) => s.sessionRunId)).toEqual([RUN_A])
    expect((await sessionRow(RUN_A)).closed_at?.toISOString()).toBe(sweepAt.toISOString())
  })

  it('2 -> 1 transition across harnesses leaves the sole survivor untouched on omitted id', async () => {
    const seenA = new Date(NOW.getTime() - 60_000)
    const expiredB = new Date(NOW.getTime() - SESSION_LEASE_MS - 60_000)
    await seedSession({
      userId: uid,
      id: RUN_A,
      sessionId: 'survivor',
      agent: 'claude-code',
      project: '3ngram',
      lastSeenAt: seenA,
      closedAt: null,
    })
    await seedSession({
      userId: uid,
      id: RUN_B,
      sessionId: 'other',
      agent: 'codex',
      project: '3ngram',
      lastSeenAt: NOW,
      closedAt: null,
    })
    const beforeA = await sessionRow(RUN_A)
    const twoOpen = await writeMemory(memoryInput(uid))
    expect(await eventPayload(twoOpen.id)).toBeNull()
    expect(await sessionRow(RUN_A)).toEqual(beforeA)

    await ownerPool.query('UPDATE agent_sessions SET closed_at = $2 WHERE id = $1', [RUN_B, NOW])
    const afterClose = await writeMemory(memoryInput(uid))
    expect(await eventPayload(afterClose.id)).toBeNull()
    expect(await sessionRow(RUN_A)).toEqual(beforeA)

    await ownerPool.query(
      'UPDATE agent_sessions SET closed_at = NULL, last_seen_at = $2 WHERE id = $1',
      [RUN_B, expiredB],
    )
    const afterExpiry = await writeMemory(memoryInput(uid))
    expect(await eventPayload(afterExpiry.id)).toBeNull()
    expect(await sessionRow(RUN_A)).toEqual(beforeA)
  })

  it('omitted sessionRunId with missing project never attaches to an open null-project run', async () => {
    const seen = new Date(NOW.getTime() - 60_000)
    await seedSession({
      userId: uid,
      id: RUN_A,
      sessionId: 'unscoped',
      project: null,
      lastSeenAt: seen,
      closedAt: null,
    })
    const before = await sessionRow(RUN_A)
    const written = await writeMemory(memoryInput(uid, { project: undefined }))
    expect(await eventPayload(written.id)).toBeNull()
    expect(await sessionRow(RUN_A)).toEqual(before)
  })
})
