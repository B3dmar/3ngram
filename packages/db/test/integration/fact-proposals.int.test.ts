// SPDX-License-Identifier: Apache-2.0
// Fact-proposal review operations through the RUNTIME role via withTenant() —
// the production path. Owner bypasses RLS and would prove nothing
// (docs/concepts/testing.mdx).
//
// The load-bearing case here is idempotency. The insert's ON CONFLICT target
// has to INFER the partial expression index `fact_proposals_open_idx`; if it
// does not match, Postgres raises rather than skipping, so "re-running an
// extractor is a no-op" is only true against a real database. The unit test
// (test/fact-proposals.test.ts) pins the emitted SQL; this proves the database
// accepts that inference and behaves as intended.
import { sql } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { withTenant } from '../../src/client.js'
import { readUserDataExport } from '../../src/data-export.js'
import {
  type FactProposalWrite,
  insertFactProposals,
  listFactProposals,
  rejectFactProposal,
} from '../../src/fact-proposals.js'
import {
  applyFactProposal,
  FactProposalSourceNotLiveError,
} from '../../src/fact-proposals-apply.js'
import { ProposalNotFoundError } from '../../src/proposals-read.js'
import { holdOpen, ROW_LOCK, releaseHeld, track, waitForLockWait } from './concurrency.js'
import { closePools, ownerPool, resetDomainTables, seedUser } from './helpers.js'

let uid: string
let otherUid: string
let memoryId: string
let otherMemoryId: string

/** A facts/proposal row needs a parent memory (composite FK). */
async function seedMemory(userId: string, hash: string): Promise<string> {
  const r = await ownerPool.query(
    `INSERT INTO memories (user_id, memory_type, topic, content, content_hash)
     VALUES ($1, 'fact', 'fact-proposals-topic', 'fact-proposals-content', $2) RETURNING id`,
    [userId, hash],
  )
  return r.rows[0].id
}

const candidate = (overrides: Partial<FactProposalWrite> = {}): FactProposalWrite => ({
  userId: uid,
  memoryId,
  subject: 'lift.back_squat',
  predicate: 'top_set.weight_kg',
  value: '98',
  memoryType: 'fact',
  ...overrides,
})

const insert = (rows: FactProposalWrite[], userId = uid) =>
  withTenant(userId, (tx) => insertFactProposals(tx, rows))

const list = (userId = uid) => withTenant(userId, (tx) => listFactProposals(tx, userId, {}))

async function countFacts(userId: string): Promise<number> {
  const r = await ownerPool.query('SELECT count(*)::int AS n FROM facts WHERE user_id = $1', [
    userId,
  ])
  return r.rows[0].n
}

beforeAll(async () => {
  await resetDomainTables()
}, 120_000)

beforeEach(async () => {
  await resetDomainTables()
  uid = await seedUser('fact-proposals@test.local')
  otherUid = await seedUser('fact-proposals-other@test.local')
  memoryId = await seedMemory(uid, `fp-${Date.now()}-${Math.random()}`)
  otherMemoryId = await seedMemory(otherUid, `fp-other-${Date.now()}-${Math.random()}`)
})

afterEach(releaseHeld)

afterAll(async () => {
  await resetDomainTables()
  await closePools()
})

describe('insertFactProposals idempotency (open-proposal index inference)', () => {
  it('collapses a re-proposed triple to the single OPEN row, keeping the first metadata', async () => {
    expect(await insert([candidate({ confidence: 0.5, rationale: 'first' })])).toBe(1)
    // Same (memory, subject, predicate, value) — the key deliberately ignores
    // confidence and rationale, so the re-run is a no-op and the FIRST wins.
    expect(await insert([candidate({ confidence: 0.99, rationale: 'second' })])).toBe(0)

    const rows = await list()
    expect(rows).toHaveLength(1)
    expect(rows[0]?.confidence).toBeCloseTo(0.5)
    expect(rows[0]?.rationale).toBe('first')
  })

  it('does not collapse a DIFFERENT value for the same subject/predicate', async () => {
    expect(await insert([candidate()])).toBe(1)
    expect(await insert([candidate({ value: '100' })])).toBe(1)
    expect((await list()).map((row) => row.value).sort()).toEqual(['100', '98'])
  })

  it('allows re-proposing the same triple once the open row is DECIDED', async () => {
    expect(await insert([candidate()])).toBe(1)
    const [open] = await list()
    await withTenant(uid, (tx) => rejectFactProposal(tx, uid, open?.id as string))
    // The partial index only constrains status='proposed', so a rejected row
    // does not block a fresh proposal of the same claim.
    expect(await insert([candidate()])).toBe(1)
    expect(await list()).toHaveLength(2)
  })

  it('inserts a batch in one statement and skips only the colliding member', async () => {
    expect(await insert([candidate()])).toBe(1)
    expect(await insert([candidate(), candidate({ predicate: 'top_set.reps', value: '3' })])).toBe(
      1,
    )
    expect(await list()).toHaveLength(2)
  })
})

describe('rejectFactProposal', () => {
  it('flips proposed -> rejected and stamps decided_at, writing no fact', async () => {
    await insert([candidate()])
    const [open] = await list()

    const rejected = await withTenant(uid, (tx) => rejectFactProposal(tx, uid, open?.id as string))
    expect(rejected.status).toBe('rejected')
    expect(rejected.decidedAt).not.toBeNull()
    expect(await countFacts(uid)).toBe(0)
  })

  it('raises ProposalNotFoundError on an already-decided proposal', async () => {
    await insert([candidate()])
    const [open] = await list()
    await withTenant(uid, (tx) => rejectFactProposal(tx, uid, open?.id as string))

    await expect(
      withTenant(uid, (tx) => rejectFactProposal(tx, uid, open?.id as string)),
    ).rejects.toBeInstanceOf(ProposalNotFoundError)
  })
})

describe('applyFactProposal', () => {
  it('writes the fact and decides the row in one transaction', async () => {
    await insert([candidate({ confidence: 0.75 })])
    const [open] = await list()

    const { factId, proposal } = await withTenant(uid, (tx) =>
      applyFactProposal(tx, uid, open?.id as string),
    )
    expect(proposal.status).toBe('applied')
    expect(proposal.decidedAt).not.toBeNull()

    const facts = await ownerPool.query(
      'SELECT id, user_id, memory_id, subject, predicate, value, confidence, basis, valid_to, source_fact_proposal_id FROM facts WHERE user_id = $1',
      [uid],
    )
    expect(facts.rowCount).toBe(1)
    expect(facts.rows[0].id).toBe(factId)
    expect(facts.rows[0].source_fact_proposal_id).toBe(open?.id)
    const exported = await withTenant(uid, (tx) => readUserDataExport(tx, uid))
    expect(exported?.facts.find((fact) => fact.id === factId)?.sourceFactProposalId).toBe(open?.id)
    expect(facts.rows[0].memory_id).toBe(memoryId)
    expect(facts.rows[0].value).toBe('98')
    expect(facts.rows[0].confidence).toBeCloseTo(0.75)
    // Accepting is the owner's confirmation; the score stays the extractor's.
    expect(facts.rows[0].basis).toBe('stated')
    // A newly asserted fact is live.
    expect(facts.rows[0].valid_to).toBeNull()
  })

  it('lands the facts column default when the proposal carries no valid_from', async () => {
    await insert([candidate()])
    const [open] = await list()
    expect(open?.validFrom).toBeNull()

    await withTenant(uid, (tx) => applyFactProposal(tx, uid, open?.id as string))

    // NOT NULL on facts: the null proposal instant falls through to now().
    const facts = await ownerPool.query('SELECT valid_from FROM facts WHERE user_id = $1', [uid])
    expect(facts.rows[0].valid_from).not.toBeNull()
  })

  it('carries an explicit validity window through to the fact', async () => {
    const validFrom = new Date('2026-01-01T00:00:00.000Z')
    await insert([candidate({ validFrom })])
    const [open] = await list()

    await withTenant(uid, (tx) => applyFactProposal(tx, uid, open?.id as string))

    const facts = await ownerPool.query('SELECT valid_from FROM facts WHERE user_id = $1', [uid])
    expect(new Date(facts.rows[0].valid_from).toISOString()).toBe(validFrom.toISOString())
  })

  it('refuses a double-apply and an apply-after-reject, writing exactly one fact', async () => {
    await insert([candidate()])
    const [open] = await list()
    await withTenant(uid, (tx) => applyFactProposal(tx, uid, open?.id as string))

    await expect(
      withTenant(uid, (tx) => applyFactProposal(tx, uid, open?.id as string)),
    ).rejects.toBeInstanceOf(ProposalNotFoundError)
    expect(await countFacts(uid)).toBe(1)

    await insert([candidate({ predicate: 'top_set.reps', value: '3' })])
    const rejected = (await list()).find((row) => row.status === 'proposed')
    await withTenant(uid, (tx) => rejectFactProposal(tx, uid, rejected?.id as string))
    await expect(
      withTenant(uid, (tx) => applyFactProposal(tx, uid, rejected?.id as string)),
    ).rejects.toBeInstanceOf(ProposalNotFoundError)
    expect(await countFacts(uid)).toBe(1)
  })

  it.each(['superseded', 'archived'])(
    'refuses a %s source without closing existing facts',
    async (state) => {
      const live = await seedMemory(uid, crypto.randomUUID())
      await ownerPool.query(
        `INSERT INTO facts (user_id, memory_id, subject, predicate, value)
      VALUES ($1, $2, 'lift.back_squat', 'top_set.weight_kg', '100')`,
        [uid, live],
      )
      await insert([candidate()])
      const [open] = await list()
      await ownerPool.query(`UPDATE memories SET status = $2, valid_to = $3 WHERE id = $1`, [
        memoryId,
        state === 'archived' ? 'archived' : 'active',
        state === 'superseded' ? new Date() : null,
      ])
      await expect(
        withTenant(uid, (tx) => applyFactProposal(tx, uid, open?.id as string)),
      ).rejects.toBeInstanceOf(FactProposalSourceNotLiveError)
      expect((await list())[0]?.status).toBe('proposed')
      const facts = await ownerPool.query('SELECT value, valid_to FROM facts WHERE user_id = $1', [
        uid,
      ])
      expect(facts.rows).toEqual([{ value: '100', valid_to: null }])
    },
  )

  it('rechecks source liveness after waiting for a concurrent retirement', async () => {
    await insert([candidate()])
    const [open] = await list()
    const retire = holdOpen(uid, (tx) =>
      tx.execute(sql`UPDATE memories SET valid_to = now() WHERE id = ${memoryId}`),
    )
    await retire.ready
    const apply = track(withTenant(uid, (tx) => applyFactProposal(tx, uid, open?.id as string)))
    await waitForLockWait({ locktype: ROW_LOCK, blockedBy: retire.pid })
    await retire.commit()
    await expect(apply).rejects.toBeInstanceOf(FactProposalSourceNotLiveError)
    expect((await list())[0]?.status).toBe('proposed')
    expect(await countFacts(uid)).toBe(0)
  })
})

describe('tenant isolation', () => {
  it("hides another tenant's proposals from list", async () => {
    await insert([candidate()])
    expect(await list(otherUid)).toEqual([])
  })

  it('refuses a cross-tenant reject and apply, writing no fact', async () => {
    await insert([candidate()])
    const [open] = await list()

    // RLS makes the row invisible to the other tenant, so a decision attempt is
    // indistinguishable from a missing proposal — by design.
    await expect(
      withTenant(otherUid, (tx) => rejectFactProposal(tx, otherUid, open?.id as string)),
    ).rejects.toBeInstanceOf(ProposalNotFoundError)
    await expect(
      withTenant(otherUid, (tx) => applyFactProposal(tx, otherUid, open?.id as string)),
    ).rejects.toBeInstanceOf(ProposalNotFoundError)

    expect(await countFacts(otherUid)).toBe(0)
    expect(await countFacts(uid)).toBe(0)
    const rows = await list()
    expect(rows[0]?.status).toBe('proposed')
  })

  it('scopes an inserted proposal to the writing tenant', async () => {
    await insert([{ ...candidate(), userId: otherUid, memoryId: otherMemoryId }], otherUid)
    expect(await list()).toEqual([])
    expect(await list(otherUid)).toHaveLength(1)
  })
})
