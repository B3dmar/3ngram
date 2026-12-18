// SPDX-License-Identifier: Apache-2.0
// Integration — what waits for review, in the briefing and the expiry sweep
// (issue #662, criteria 11 and 12), against the real runtime role:
//
//   - the expiry sweep leaves an overdue commitment with a PENDING evidence
//     proposal alone, and still expires one with none, one whose evidence
//     proposal was rejected, and one with only a pending closer proposal;
//   - the briefing's overdue item carries `pendingResolution` exactly when its
//     commitment has a pending evidence proposal, and the section count is
//     unchanged by the join;
//   - `pendingProposals` counts the tenant's pending proposals by kind, never
//     another tenant's, and each count saturates at the cap it is given.
import { closeDb, countPendingProposals, withTenant } from '@3ngram/db'
import { type ActorKind, briefingToolOutputV6Schema } from '@3ngram/schema'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  closePools,
  ownerPool,
  resetDomainTables,
  seedUser,
} from '../../../db/test/integration/helpers.js'
import { dbSurfacingRepo, surface } from '../../src/admin/surfacing.js'
import { briefing } from '../../src/read/briefing.js'
import { remember } from '../../src/write/remember.js'

const ACTOR: ActorKind = 'user_api'
const PR = 'https://github.com/B3dmar/3ngram/pull/660'
const OBSERVED = '2026-12-16T09:30:00.000Z'
const DAY_MS = 24 * 60 * 60 * 1000

let userA: string
let userB: string
let counter = 0

beforeAll(async () => {
  userA = await seedUser(`briefing-pending-a-${crypto.randomUUID()}@test.local`)
  userB = await seedUser(`briefing-pending-b-${crypto.randomUUID()}@test.local`)
})
beforeEach(resetDomainTables)
afterAll(async () => {
  await resetDomainTables()
  await closeDb()
  await closePools()
})

/** A commitment due `daysAgo` days ago, optionally with a doneWhen. */
async function overdue(userId: string, daysAgo: number, doneWhen?: string): Promise<string> {
  const { id } = await remember(
    userId,
    {
      memoryType: 'commitment',
      topic: 'aging',
      content: `aging fixture ${++counter}`,
      ...(doneWhen === undefined ? {} : { doneWhen }),
    },
    ACTOR,
  )
  await ownerPool.query('UPDATE commitments SET due_at = $1 WHERE memory_id = $2', [
    new Date(Date.now() - daysAgo * DAY_MS),
    id,
  ])
  return id
}

async function evidenceProposal(userId: string, memoryId: string, status = 'proposed') {
  await ownerPool.query(
    `INSERT INTO resolution_proposals
       (user_id, memory_id, source, evidence_reference, evidence_state, evidence_observed_at,
        status, decided_at)
     VALUES ($1, $2, 'evidence', $3, 'merged', $4, $5, CASE WHEN $5 = 'proposed' THEN NULL ELSE now() END)`,
    [userId, memoryId, PR, OBSERVED, status],
  )
}

async function closerProposal(userId: string, memoryId: string) {
  const run = await ownerPool.query(
    `INSERT INTO agent_sessions (user_id, agent, session_id, source, selector, closed_at)
     VALUES ($1, 'claude-code', $2, 'startup', '{"kind":"all"}'::jsonb, now()) RETURNING id`,
    [userId, `run-${crypto.randomUUID()}`],
  )
  await ownerPool.query(
    `INSERT INTO resolution_proposals (user_id, memory_id, source, session_run_id, probability)
     VALUES ($1, $2, 'closer', $3, 0.7)`,
    [userId, memoryId, (run.rows[0] as { id: string }).id],
  )
}

async function edgeProposal(userId: string) {
  const from = (
    await remember(
      userId,
      { memoryType: 'note', topic: 'edge', content: `edge ${++counter}` },
      ACTOR,
    )
  ).id
  const to = (
    await remember(
      userId,
      { memoryType: 'note', topic: 'edge', content: `edge ${++counter}` },
      ACTOR,
    )
  ).id
  await ownerPool.query(
    `INSERT INTO consolidation_proposals (user_id, from_id, to_id, edge_type, memory_type, similarity)
     VALUES ($1, $2, $3, 'extends', 'note', 0.93)`,
    [userId, from, to],
  )
}

async function status(memoryId: string): Promise<string | undefined> {
  const r = await ownerPool.query('SELECT status FROM commitments WHERE memory_id = $1', [memoryId])
  return (r.rows[0] as { status: string } | undefined)?.status
}

describe('evidence-aware aging (issue #662)', () => {
  it('does not expire a commitment with a pending evidence proposal; expires the rest', async () => {
    const waiting = await overdue(userA, 30, PR)
    const bare = await overdue(userA, 30, PR)
    const rejected = await overdue(userA, 30, PR)
    const closer = await overdue(userA, 30)
    await evidenceProposal(userA, waiting)
    await evidenceProposal(userA, rejected, 'rejected')
    await closerProposal(userA, closer)

    const repo = {
      listTenantIds: async () => [userA],
      sweepCommitments: dbSurfacingRepo.sweepCommitments,
    }
    const result = await surface(repo, new Date(), { expiryGraceDays: 14 })
    expect(result.expired).toBe(3)
    expect(await status(waiting)).toBe('open')
    for (const memoryId of [bare, rejected, closer]) expect(await status(memoryId)).toBe('expired')
  })

  it('expires it once the evidence proposal is decided', async () => {
    const waiting = await overdue(userA, 30, PR)
    await evidenceProposal(userA, waiting)
    const repo = {
      listTenantIds: async () => [userA],
      sweepCommitments: dbSurfacingRepo.sweepCommitments,
    }
    expect((await surface(repo, new Date(), { expiryGraceDays: 14 })).expired).toBe(0)
    await ownerPool.query(
      "UPDATE resolution_proposals SET status = 'rejected', decided_at = now() WHERE memory_id = $1",
      [waiting],
    )
    expect((await surface(repo, new Date(), { expiryGraceDays: 14 })).expired).toBe(1)
  })
})

describe('briefing pending state (issue #662)', () => {
  it('carries pendingResolution on the overdue item with pending evidence only', async () => {
    const waiting = await overdue(userA, 3, PR)
    const closer = await overdue(userA, 2)
    const plain = await overdue(userA, 1, PR)
    await evidenceProposal(userA, waiting)
    await closerProposal(userA, closer)

    const result = await briefing(userA, {
      selector: { kind: 'all' },
      mode: 'full',
      now: new Date(),
    })
    expect(briefingToolOutputV6Schema.safeParse(result).success).toBe(true)
    expect(result.overdue.count).toBe(3)
    const byMemory = new Map(result.overdue.items.map((item) => [item.memoryId, item]))
    expect(byMemory.get(waiting)?.pendingResolution).toEqual({
      reference: PR,
      observedState: 'merged',
      observedAt: OBSERVED,
    })
    expect(byMemory.get(closer)).not.toHaveProperty('pendingResolution')
    expect(byMemory.get(plain)).not.toHaveProperty('pendingResolution')
  })

  it("counts this tenant's pending proposals by kind, never another tenant's", async () => {
    const waiting = await overdue(userA, 1, PR)
    await evidenceProposal(userA, waiting)
    await closerProposal(userA, await overdue(userA, 1))
    await evidenceProposal(userA, await overdue(userA, 1, PR), 'rejected')
    await edgeProposal(userA)
    await closerProposal(userB, await overdue(userB, 1))
    await edgeProposal(userB)

    const result = await briefing(userA, {
      selector: { kind: 'all' },
      sections: ['blockers'],
      now: new Date(),
    })
    expect(result.pendingProposals).toEqual({ edge: 1, fact: 0, resolution: 2, retention: 0 })
  })

  it('saturates each count at the cap it is given', async () => {
    for (let i = 0; i < 3; i++) await closerProposal(userA, await overdue(userA, 1))
    const counts = await withTenant(userA, (tx) => countPendingProposals(tx, userA, 2))
    expect(counts).toEqual({ edge: 0, fact: 0, resolution: 2, retention: 0 })
  })
})
