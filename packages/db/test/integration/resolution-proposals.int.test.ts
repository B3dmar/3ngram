// SPDX-License-Identifier: Apache-2.0
// Resolution-proposal store (issue #229) through the RUNTIME role via
// withTenant(), the production path (the table is FORCE RLS).
//
// Covers: insert round-trip; one OPEN proposal per commitment (a repeat insert
// is a no-op, re-proposal after a decision is allowed); decide is a
// compare-and-set (a second decision misses); the probability CHECK; the
// keyset source and count; tenant isolation through the accessors and raw SQL;
// RLS fails closed with no tenant bound; FORCE. Evidence rows (issue #662):
// the per-source column CHECKs, the evidence unique index, one open proposal
// per commitment across both sources, erasure and export of the reference.
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { eraseAccountData } from '../../src/account-delete.js'
import { withTenant } from '../../src/client.js'
import { readUserDataExport } from '../../src/data-export.js'
import { listResolutionProposalsAfter } from '../../src/proposals-page.js'
import { ProposalNotFoundError } from '../../src/proposals-read.js'
import {
  countResolutionProposals,
  decideResolutionProposal,
  getOpenResolutionProposal,
  insertResolutionProposals,
} from '../../src/resolution-proposals.js'
import { resolutionProposals } from '../../src/schema/memory.js'
import {
  closePools,
  ownerPool,
  resetDomainTables,
  seedUser,
  withTestTransaction,
} from './helpers.js'

let userA: string
let userB: string

/** A commitment memory plus its commitments row (owner pool fixture setup). */
async function seedCommitment(userId: string, status = 'open'): Promise<string> {
  const r = await ownerPool.query(
    `INSERT INTO memories (user_id, content, memory_type, topic, scope, content_hash)
     VALUES ($1, 'fixture commitment', 'commitment', 'fixture', 'work', md5(random()::text))
     RETURNING id`,
    [userId],
  )
  const memoryId = (r.rows[0] as { id: string }).id
  await ownerPool.query(
    `INSERT INTO commitments (user_id, memory_id, status, resolved_at)
     VALUES ($1, $2, $3, CASE WHEN $3 = 'resolved' THEN now() END)`,
    [userId, memoryId, status],
  )
  return memoryId
}

/** A memory with NO commitment riding it (e.g. a blocker). */
async function seedBlocker(userId: string): Promise<string> {
  const r = await ownerPool.query(
    `INSERT INTO memories (user_id, content, memory_type, topic, scope, content_hash)
     VALUES ($1, 'fixture blocker', 'blocker', 'fixture', 'work', md5(random()::text))
     RETURNING id`,
    [userId],
  )
  return (r.rows[0] as { id: string }).id
}

/** A closed agent-session run owned by `userId`. */
async function seedRun(userId: string): Promise<string> {
  const r = await ownerPool.query(
    `INSERT INTO agent_sessions (user_id, agent, session_id, source, selector, closed_at)
     VALUES ($1, 'claude-code', $2, 'startup', '{"kind":"all"}'::jsonb, now())
     RETURNING id`,
    [userId, `run-${crypto.randomUUID()}`],
  )
  return (r.rows[0] as { id: string }).id
}

beforeEach(async () => {
  await resetDomainTables()
  userA = await seedUser(`resolution-a-${crypto.randomUUID()}@test.local`)
  userB = await seedUser(`resolution-b-${crypto.randomUUID()}@test.local`)
})

afterAll(closePools)

describe('resolution proposal store (runtime role, withTenant)', () => {
  it('inserts, keeps one OPEN proposal per commitment, and re-proposes after a decision', async () => {
    const memoryId = await seedCommitment(userA)
    const run = await seedRun(userA)
    const insert = () =>
      withTenant(userA, (tx) =>
        insertResolutionProposals(tx, userA, run, [{ memoryId, probability: 0.7 }]),
      )
    expect(await insert()).toBe(1)
    expect(await insert()).toBe(0)
    const [open] = await withTenant(userA, (tx) =>
      listResolutionProposalsAfter(tx, userA, { status: 'proposed', limit: 10 }),
    )
    expect(open?.record).toMatchObject({ memoryId, sessionRunId: run, status: 'proposed' })
    // Double precision: the probability reads back exactly as written.
    expect(open?.record.probability).toBe(0.7)

    const id = open?.record.id as string
    const rejected = await withTenant(userA, (tx) =>
      decideResolutionProposal(tx, userA, id, 'rejected'),
    )
    expect(rejected.status).toBe('rejected')
    expect(rejected.decidedAt).not.toBeNull()
    // The SAME run never re-stages what a reviewer decided (a retried pass)...
    expect(await insert()).toBe(0)
    // ...but a later run may propose the commitment again (the open index is partial).
    const laterRun = await seedRun(userA)
    expect(
      await withTenant(userA, (tx) =>
        insertResolutionProposals(tx, userA, laterRun, [{ memoryId, probability: 0.7 }]),
      ),
    ).toBe(1)
    expect(await withTenant(userA, (tx) => countResolutionProposals(tx, userA))).toBe(2)
    expect(await withTenant(userA, (tx) => countResolutionProposals(tx, userA, 'proposed'))).toBe(1)
  })

  it('decides by compare-and-set: a second decision, or a read of a decided one, misses', async () => {
    const memoryId = await seedCommitment(userA)
    const run = await seedRun(userA)
    await withTenant(userA, (tx) =>
      insertResolutionProposals(tx, userA, run, [{ memoryId, probability: 0.6 }]),
    )
    const [row] = await withTenant(userA, (tx) =>
      listResolutionProposalsAfter(tx, userA, { limit: 1 }),
    )
    const id = row?.record.id as string
    expect((await withTenant(userA, (tx) => getOpenResolutionProposal(tx, userA, id))).id).toBe(id)
    await withTenant(userA, (tx) => decideResolutionProposal(tx, userA, id, 'applied'))
    await expect(
      withTenant(userA, (tx) => decideResolutionProposal(tx, userA, id, 'rejected')),
    ).rejects.toBeInstanceOf(ProposalNotFoundError)
    await expect(
      withTenant(userA, (tx) => getOpenResolutionProposal(tx, userA, id)),
    ).rejects.toBeInstanceOf(ProposalNotFoundError)
  })

  it('stages only still-open commitments: never a settled one, never a blocker', async () => {
    const run = await seedRun(userA)
    const open = await seedCommitment(userA, 'open')
    const waiting = await seedCommitment(userA, 'waiting')
    const expired = await seedCommitment(userA, 'expired')
    const resolved = await seedCommitment(userA, 'resolved')
    const blocker = await seedBlocker(userA)
    const inserted = await withTenant(userA, (tx) =>
      insertResolutionProposals(
        tx,
        userA,
        run,
        [open, waiting, expired, resolved, blocker].map((memoryId) => ({
          memoryId,
          probability: 0.6,
        })),
      ),
    )
    expect(inserted).toBe(2)
    const rows = await withTenant(userA, (tx) =>
      listResolutionProposalsAfter(tx, userA, { limit: 10 }),
    )
    expect(rows.map((r) => r.record.memoryId).sort()).toEqual([open, waiting].sort())
  })

  it('the DB CHECK rejects a probability outside [0, 1]', async () => {
    const memoryId = await seedCommitment(userA)
    const run = await seedRun(userA)
    await expect(
      withTenant(userA, (tx) =>
        insertResolutionProposals(tx, userA, run, [{ memoryId, probability: 1.2 }]),
      ),
    ).rejects.toThrow()
  })

  it('refuses a proposal over another tenant’s memory or run', async () => {
    // Another tenant's commitment is invisible to the staging filter (RLS +
    // user_id), so nothing is staged...
    const foreignMemory = await seedCommitment(userB)
    const run = await seedRun(userA)
    expect(
      await withTenant(userA, (tx) =>
        insertResolutionProposals(tx, userA, run, [{ memoryId: foreignMemory, probability: 0.6 }]),
      ),
    ).toBe(0)
    // ...and a foreign run breaks the tenant-composite FK.
    const memoryId = await seedCommitment(userA)
    const foreignRun = await seedRun(userB)
    await expect(
      withTenant(userA, (tx) =>
        insertResolutionProposals(tx, userA, foreignRun, [{ memoryId, probability: 0.6 }]),
      ),
    ).rejects.toThrow()
  })

  it('isolates tenants: B neither lists, decides nor reads A’s proposal', async () => {
    const memoryId = await seedCommitment(userA)
    const run = await seedRun(userA)
    await withTenant(userA, (tx) =>
      insertResolutionProposals(tx, userA, run, [{ memoryId, probability: 0.6 }]),
    )
    const [row] = await withTenant(userA, (tx) =>
      listResolutionProposalsAfter(tx, userA, { limit: 1 }),
    )
    const id = row?.record.id as string
    expect(
      await withTenant(userB, (tx) => listResolutionProposalsAfter(tx, userB, { limit: 10 })),
    ).toEqual([])
    await expect(
      withTenant(userB, (tx) => decideResolutionProposal(tx, userB, id, 'applied')),
    ).rejects.toBeInstanceOf(ProposalNotFoundError)
    await withTestTransaction(async (conn) => {
      await conn.query(`SELECT set_config('app.user_id', $1, true)`, [userB])
      const read = await conn.query('SELECT * FROM resolution_proposals WHERE id = $1', [id])
      expect(read.rowCount).toBe(0)
      const updated = await conn.query(
        `UPDATE resolution_proposals SET status = 'applied' WHERE id = $1`,
        [id],
      )
      expect(updated.rowCount).toBe(0)
    })
    await withTestTransaction(async (conn) => {
      const r = await conn.query('SELECT * FROM resolution_proposals')
      expect(r.rowCount).toBe(0)
    })
    expect((await withTenant(userA, (tx) => getOpenResolutionProposal(tx, userA, id))).status).toBe(
      'proposed',
    )
  })

  it('FORCEs RLS: the table is in the forced tenant set', async () => {
    const r = await ownerPool.query(
      `SELECT relforcerowsecurity FROM pg_class WHERE relname = 'resolution_proposals'`,
    )
    expect(r.rows[0]?.relforcerowsecurity).toBe(true)
  })
})

const PR = 'https://github.com/B3dmar/3ngram/pull/660'
const ISSUE = 'https://github.com/B3dmar/3ngram/issues/166'
const OBSERVED = new Date('2026-12-16T18:30:00.000Z')

/** Columns of one resolution_proposals row, written through the runtime role. */
type RowWrite = Partial<typeof resolutionProposals.$inferInsert>

async function insertRow(userId: string, memoryId: string, row: RowWrite): Promise<string> {
  const [inserted] = await withTenant(userId, (tx) =>
    tx
      .insert(resolutionProposals)
      .values({ userId, memoryId, ...row })
      .returning({ id: resolutionProposals.id }),
  )
  if (inserted === undefined) throw new Error('expected a row')
  return inserted.id
}

/** An evidence row: a reference, a done state, an observed time, no run, no probability. */
function evidence(reference = PR, evidenceState = 'merged'): RowWrite {
  return {
    source: 'evidence',
    evidenceReference: reference,
    // Callers pass out-of-enum states on purpose to hit the CHECK constraint.
    evidenceState: evidenceState as RowWrite['evidenceState'],
    evidenceObservedAt: OBSERVED,
  }
}

/** The Postgres error code an insert fails with, or null when it succeeds. */
async function failureCode(write: () => Promise<unknown>): Promise<string | null> {
  try {
    await write()
    return null
  } catch (error) {
    const cause = (error as { cause?: { code?: string } }).cause
    return cause?.code ?? (error as { code?: string }).code ?? 'unknown'
  }
}

describe('evidence resolution proposals: storage (issue #662)', () => {
  it('stores an evidence row with no run and no probability, and reads it back', async () => {
    const memoryId = await seedCommitment(userA)
    const id = await insertRow(userA, memoryId, evidence())
    const open = await withTenant(userA, (tx) => getOpenResolutionProposal(tx, userA, id))
    expect(open).toMatchObject({
      memoryId,
      source: 'evidence',
      sessionRunId: null,
      probability: null,
      evidenceReference: PR,
      evidenceState: 'merged',
      evidenceObservedAt: OBSERVED,
      status: 'proposed',
    })
  })

  it('stages closer rows with source closer', async () => {
    const memoryId = await seedCommitment(userA)
    const run = await seedRun(userA)
    await withTenant(userA, (tx) =>
      insertResolutionProposals(tx, userA, run, [{ memoryId, probability: 0.6 }]),
    )
    const [row] = await withTenant(userA, (tx) =>
      listResolutionProposalsAfter(tx, userA, { limit: 5 }),
    )
    expect(row?.record).toMatchObject({ source: 'closer', sessionRunId: run, evidenceState: null })
  })

  it('the per-source CHECKs refuse a row that mixes the two shapes', async () => {
    const memoryId = await seedCommitment(userA)
    const run = await seedRun(userA)
    const refused: Record<string, RowWrite> = {
      'evidence with a run': { ...evidence(), sessionRunId: run },
      'evidence with a probability': { ...evidence(), probability: 0.7 },
      'evidence without a state': { ...evidence(), evidenceState: null },
      'evidence without an observed time': { ...evidence(), evidenceObservedAt: null },
      'evidence with a state outside the enum': evidence(PR, 'closed'),
      'closer without a run': { source: 'closer', probability: 0.6 },
      'closer without a probability': { source: 'closer', sessionRunId: run },
      'closer with evidence': { sessionRunId: run, probability: 0.6, evidenceReference: PR },
      'an unknown source': { ...evidence(), source: 'guess' as RowWrite['source'] },
      'an empty reference': evidence(''),
    }
    for (const [name, row] of Object.entries(refused)) {
      expect([name, await failureCode(() => insertRow(userA, memoryId, row))]).toEqual([
        name,
        '23514',
      ])
    }
  })

  it('never stages the same evidence twice, even after a rejection; other evidence may stage', async () => {
    const memoryId = await seedCommitment(userA)
    const first = await insertRow(userA, memoryId, evidence(PR))
    await withTenant(userA, (tx) => decideResolutionProposal(tx, userA, first, 'rejected'))
    // Same (commitment, reference, state): refused by resolution_proposals_evidence_uq.
    expect(await failureCode(() => insertRow(userA, memoryId, evidence(PR)))).toBe('23505')
    // A different reference stages.
    await insertRow(userA, memoryId, evidence(ISSUE, 'completed'))
    expect(await withTenant(userA, (tx) => countResolutionProposals(tx, userA))).toBe(2)
  })

  it('keeps one open proposal per commitment across both sources', async () => {
    const memoryId = await seedCommitment(userA)
    const run = await seedRun(userA)
    await withTenant(userA, (tx) =>
      insertResolutionProposals(tx, userA, run, [{ memoryId, probability: 0.6 }]),
    )
    expect(await failureCode(() => insertRow(userA, memoryId, evidence()))).toBe('23505')
  })

  it('bounds commitments.done_when to 1-300 characters', async () => {
    const memoryId = await seedCommitment(userA)
    const setDoneWhen = (value: string | null) =>
      ownerPool.query('UPDATE commitments SET done_when = $2 WHERE memory_id = $1', [
        memoryId,
        value,
      ])
    await setDoneWhen(PR)
    await setDoneWhen(null)
    expect(await failureCode(() => setDoneWhen(''))).toBe('23514')
    expect(await failureCode(() => setDoneWhen('x'.repeat(301)))).toBe('23514')
  })

  it('exports done_when and the evidence columns, and erasure clears both texts', async () => {
    const memoryId = await seedCommitment(userA)
    await ownerPool.query('UPDATE commitments SET done_when = $2 WHERE memory_id = $1', [
      memoryId,
      PR,
    ])
    // Two rejected rows of one commitment that differ only by reference: nulling
    // both references must not collide on the evidence unique index.
    const first = await insertRow(userA, memoryId, evidence(PR))
    await withTenant(userA, (tx) => decideResolutionProposal(tx, userA, first, 'rejected'))
    await insertRow(userA, memoryId, evidence(ISSUE))
    const other = await seedCommitment(userB)
    await insertRow(userB, other, evidence(PR))

    const exported = await withTenant(userA, (tx) => readUserDataExport(tx, userA))
    expect(exported?.commitments).toEqual([expect.objectContaining({ memoryId, doneWhen: PR })])
    expect(exported?.resolutionProposals.map((p) => p.evidenceReference).sort()).toEqual(
      [ISSUE, PR].sort(),
    )
    expect(exported?.resolutionProposals[0]).toMatchObject({
      source: 'evidence',
      evidenceState: 'merged',
      evidenceObservedAt: OBSERVED,
    })

    await withTenant(userA, (tx) => eraseAccountData(tx, userA, new Date()))
    const texts = await ownerPool.query(
      `SELECT c.done_when, p.evidence_reference, p.evidence_state, p.user_id = $1 AS mine
       FROM resolution_proposals p JOIN commitments c ON c.memory_id = p.memory_id`,
      [userA],
    )
    for (const row of texts.rows) {
      if (row.mine) expect(row).toMatchObject({ done_when: null, evidence_reference: null })
      else expect(row.evidence_reference).toBe(PR)
    }
    // The skeleton survives: both of A's rows, with their states.
    expect(texts.rows.filter((r) => r.mine).map((r) => r.evidence_state)).toEqual([
      'merged',
      'merged',
    ])
  })
})
