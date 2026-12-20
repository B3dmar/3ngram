// SPDX-License-Identifier: Apache-2.0
// Integration — staging an evidence resolution proposal (issue #662, criteria
// 4, 5 and 6) through core against the real runtime role:
//
//   - one proposal at a time: a second observation returns the pending one, and
//     a pending closer proposal is returned the same way, staging nothing;
//   - rejections remembered: a rejected (commitment, reference, state) is
//     returned as decided and never staged again, while a different reference
//     stages;
//   - the refusals: a commitment that is not open or waiting, a reference that
//     is not its doneWhen, an observation past the skew, and a memory id with
//     no commitment in this account (another tenant's included, same error);
//   - a memory reference is read by the server, which ignores the claim and
//     records its own observation time: a resolved commitment and a blocker
//     that resolve archived are done; an open or expired commitment and an
//     archived-not-resolved blocker are not; a superseded memory reports its
//     successor;
//   - staging against the expiry sweep (issue #713): each takes the commitment
//     row lock, so a commitment is never left expired with a pending proposal;
//   - an account erased while a request waits is refused (AccountDeletedError),
//     so the reference erasure cleared is never written back.
import { AccountDeletedError, CommitmentNotFoundError, closeDb } from '@3ngram/db'
import type { ActorKind, StageEvidenceProposalBody } from '@3ngram/schema'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
// The two-connection harness runs its held transaction on the db package's own
// sources, so the erasure below is the source module too, and so is its pool.
import { eraseAccountData } from '../../../db/src/account-delete.js'
import { closeDb as closeSourceDb } from '../../../db/src/client.js'
import { sweepCommitments } from '../../../db/src/commitments.js'
import {
  guardEvidenceStaging,
  insertEvidenceProposal,
  readCommitmentForEvidence,
} from '../../../db/src/evidence-proposals.js'
import {
  assertPending,
  gate,
  holdOpen,
  lockMemoryThenTouchCommitment,
  ROW_LOCK,
  releaseHeld,
  track,
  waitForLockWait,
} from '../../../db/test/integration/concurrency.js'
import {
  closePools,
  ownerPool,
  resetDomainTables,
  seedUser,
} from '../../../db/test/integration/helpers.js'
import {
  EvidenceStageRefusedError,
  stageEvidenceProposal,
} from '../../src/admin/evidence-proposals.js'
import { rejectProposalAnyKind } from '../../src/admin/proposals.js'
import { dbSurfacingRepo } from '../../src/admin/surfacing.js'
import { archiveMemory } from '../../src/write/archive.js'
import { resolveByMemoryId } from '../../src/write/commitments.js'
import { remember } from '../../src/write/remember.js'
import { revise } from '../../src/write/revise.js'

const ACTOR: ActorKind = 'user_api'
const PR = 'https://github.com/B3dmar/3ngram/pull/660'
const ISSUE = 'https://github.com/B3dmar/3ngram/issues/166'
const NOW = new Date('2026-12-16T12:00:00.000Z')
const OBSERVED = '2026-12-16T11:59:00.000Z'

let userA: string
let userB: string
let counter = 0

beforeAll(async () => {
  userA = await seedUser(`evidence-stage-a-${crypto.randomUUID()}@test.local`)
  userB = await seedUser(`evidence-stage-b-${crypto.randomUUID()}@test.local`)
})
beforeEach(resetDomainTables)
afterEach(releaseHeld)
afterAll(async () => {
  await resetDomainTables()
  await closeDb()
  await closeSourceDb()
  await closePools()
})

async function remembered(
  userId: string,
  memoryType: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const { id } = await remember(
    userId,
    { memoryType, topic: 'evidence', content: `evidence fixture ${++counter}`, ...extra },
    ACTOR,
  )
  return id
}

const commitment = (doneWhen?: string) =>
  remembered(userA, 'commitment', doneWhen === undefined ? {} : { doneWhen })

function body(memoryId: string, reference: string, extra: Partial<StageEvidenceProposalBody> = {}) {
  const observedState = reference === PR ? 'merged' : reference === ISSUE ? 'completed' : 'resolved'
  return { memoryId, reference, observedState, observedAt: OBSERVED, ...extra } as const
}

async function proposalCount(userId: string): Promise<number> {
  const r = await ownerPool.query(
    'SELECT count(*)::int AS n FROM resolution_proposals WHERE user_id = $1',
    [userId],
  )
  return (r.rows[0] as { n: number }).n
}

async function refusal(promise: Promise<unknown>): Promise<EvidenceStageRefusedError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(EvidenceStageRefusedError)
  return error as EvidenceStageRefusedError
}

describe('one evidence proposal at a time (issue #662)', () => {
  it('stages an observation, then returns it as pending instead of staging another', async () => {
    const memoryId = await commitment(PR)
    const first = await stageEvidenceProposal(userA, body(memoryId, PR), NOW)
    expect(first.outcome).toBe('staged')
    expect(first.proposal).toMatchObject({
      memoryId,
      source: 'evidence',
      evidenceReference: PR,
      evidenceState: 'merged',
      evidenceObservedAt: new Date(OBSERVED),
      sessionRunId: null,
      probability: null,
      status: 'proposed',
    })

    const second = await stageEvidenceProposal(userA, body(memoryId, PR), NOW)
    expect(second).toEqual({ outcome: 'pending', proposal: first.proposal })
    expect(await proposalCount(userA)).toBe(1)
  })

  it('returns a pending closer proposal and stages nothing', async () => {
    const memoryId = await commitment(ISSUE)
    const run = await ownerPool.query(
      `INSERT INTO agent_sessions (user_id, agent, session_id, source, selector, closed_at)
       VALUES ($1, 'claude-code', $2, 'startup', '{"kind":"all"}'::jsonb, now()) RETURNING id`,
      [userA, `run-${crypto.randomUUID()}`],
    )
    const runId = (run.rows[0] as { id: string }).id
    // A closer-sourced row stored before the closer was removed.
    await ownerPool.query(
      `INSERT INTO resolution_proposals (user_id, memory_id, source, session_run_id, probability)
       VALUES ($1, $2, 'closer', $3, 0.7)`,
      [userA, memoryId, runId],
    )

    const result = await stageEvidenceProposal(userA, body(memoryId, ISSUE), NOW)
    expect(result.outcome).toBe('pending')
    expect(result.proposal).toMatchObject({ memoryId, source: 'closer', sessionRunId: runId })
    expect(await proposalCount(userA)).toBe(1)
  })

  it('never stages a rejected observation again, while a different reference stages', async () => {
    const memoryId = await commitment(PR)
    const staged = await stageEvidenceProposal(userA, body(memoryId, PR), NOW)
    await rejectProposalAnyKind(userA, staged.proposal.id)

    const again = await stageEvidenceProposal(userA, body(memoryId, PR), NOW)
    expect(again.outcome).toBe('decided')
    expect(again.proposal).toMatchObject({ id: staged.proposal.id, status: 'rejected' })
    expect(await proposalCount(userA)).toBe(1)

    // The owner points doneWhen elsewhere on the same commitment row.
    await ownerPool.query('UPDATE commitments SET done_when = $1 WHERE memory_id = $2', [
      ISSUE,
      memoryId,
    ])
    const other = await stageEvidenceProposal(userA, body(memoryId, ISSUE), NOW)
    expect(other.outcome).toBe('staged')
    expect(other.proposal).toMatchObject({ evidenceReference: ISSUE, evidenceState: 'completed' })
    expect(await proposalCount(userA)).toBe(2)
  })
})

describe('staging refusals (issue #662)', () => {
  it('refuses a commitment that is not open or waiting', async () => {
    for (const to of ['resolved', 'expired'] as const) {
      const memoryId = await commitment(PR)
      await resolveByMemoryId(userA, memoryId, to, ACTOR)
      const error = await refusal(stageEvidenceProposal(userA, body(memoryId, PR), NOW))
      expect(error.code).toBe('commitment_not_open')
    }
    const waiting = await commitment(PR)
    await resolveByMemoryId(userA, waiting, 'waiting', ACTOR)
    expect((await stageEvidenceProposal(userA, body(waiting, PR), NOW)).outcome).toBe('staged')
  })

  it('refuses a reference that is not the commitment doneWhen, or no doneWhen at all', async () => {
    for (const memoryId of [await commitment(ISSUE), await commitment()]) {
      const error = await refusal(stageEvidenceProposal(userA, body(memoryId, PR), NOW))
      expect(error.code).toBe('reference_mismatch')
    }
    expect(await proposalCount(userA)).toBe(0)
  })

  it('allows five minutes of clock skew and refuses an observation past it', async () => {
    const memoryId = await commitment(PR)
    const late = new Date(NOW.getTime() + 5 * 60 * 1000 + 1).toISOString()
    const error = await refusal(
      stageEvidenceProposal(userA, body(memoryId, PR, { observedAt: late }), NOW),
    )
    expect(error.code).toBe('observed_in_future')
    expect(error.message).not.toContain(PR)

    const edge = new Date(NOW.getTime() + 5 * 60 * 1000).toISOString()
    const staged = await stageEvidenceProposal(userA, body(memoryId, PR, { observedAt: edge }), NOW)
    expect(staged.outcome).toBe('staged')
  })

  it("names no commitment for a missing id, another type, or another tenant's commitment", async () => {
    const foreign = await remembered(userB, 'commitment', { doneWhen: PR })
    const decision = await remembered(userA, 'decision')
    const messages: string[] = []
    for (const memoryId of [foreign, decision, crypto.randomUUID()]) {
      const error = await stageEvidenceProposal(userA, body(memoryId, PR), NOW).then(
        () => null,
        (e: unknown) => e,
      )
      expect(error).toBeInstanceOf(CommitmentNotFoundError)
      messages.push((error as Error).message)
    }
    expect(new Set(messages).size).toBe(1)
    expect(await proposalCount(userA)).toBe(0)
    expect(await proposalCount(userB)).toBe(0)
  })
})

describe('memory references are read by the server (issue #662)', () => {
  it('stages a resolved commitment as resolved at the server time, ignoring the claim', async () => {
    const target = await commitment()
    const memoryId = await commitment(target)
    const open = await refusal(stageEvidenceProposal(userA, body(memoryId, target), NOW))
    expect(open.code).toBe('target_not_done')

    await resolveByMemoryId(userA, target, 'resolved', ACTOR)
    const staged = await stageEvidenceProposal(userA, body(memoryId, target), NOW)
    expect(staged.outcome).toBe('staged')
    expect(staged.proposal).toMatchObject({
      evidenceReference: target,
      evidenceState: 'resolved',
      evidenceObservedAt: NOW,
    })
  })

  it('is not done for an expired commitment', async () => {
    const target = await commitment()
    await resolveByMemoryId(userA, target, 'expired', ACTOR)
    const memoryId = await commitment(target)
    const error = await refusal(stageEvidenceProposal(userA, body(memoryId, target), NOW))
    expect(error.code).toBe('target_not_done')
  })

  it('is done for a blocker resolve archived, not for one the archive route archived', async () => {
    const resolvedBlocker = await remembered(userA, 'blocker')
    const archivedBlocker = await remembered(userA, 'blocker')
    await resolveByMemoryId(userA, resolvedBlocker, 'resolved', ACTOR)
    await archiveMemory(userA, archivedBlocker, ACTOR)

    const onResolved = await commitment(resolvedBlocker)
    expect(
      (await stageEvidenceProposal(userA, body(onResolved, resolvedBlocker), NOW)).outcome,
    ).toBe('staged')
    const onArchived = await commitment(archivedBlocker)
    const error = await refusal(
      stageEvidenceProposal(userA, body(onArchived, archivedBlocker), NOW),
    )
    expect(error.code).toBe('target_not_done')
  })

  it('reports the successor of a superseded memory and stages nothing', async () => {
    const target = await commitment()
    const memoryId = await commitment(target)
    const { id: successor } = await revise(
      userA,
      {
        memoryType: 'commitment',
        topic: 'evidence',
        content: 'revised target',
        predecessorId: target,
      },
      ACTOR,
    )
    await resolveByMemoryId(userA, successor, 'resolved', ACTOR)

    const error = await refusal(stageEvidenceProposal(userA, body(memoryId, target), NOW))
    expect(error.code).toBe('target_superseded')
    expect(error.successorId).toBe(successor)
    expect(error.message).toContain(successor)
    expect(await proposalCount(userA)).toBe(0)
  })
})

describe('staging against account erasure (issue #662)', () => {
  it('refuses a request that waited on an erasure, writing no reference back', async () => {
    const userC = await seedUser(`evidence-stage-c-${crypto.randomUUID()}@test.local`)
    const memoryId = await remembered(userC, 'commitment', { doneWhen: PR })
    const erase = holdOpen(userC, (tx) => eraseAccountData(tx, userC, new Date()))
    await erase.ready
    const staging = track(stageEvidenceProposal(userC, body(memoryId, PR), NOW))
    await waitForLockWait({ locktype: 'advisory', blockedBy: erase.pid })
    await erase.commit()
    await expect(staging).rejects.toBeInstanceOf(AccountDeletedError)
    expect(await proposalCount(userC)).toBe(0)
  })
})

describe('staging against the commitment expiry sweep (issue #713)', () => {
  async function overdueCommitment(): Promise<string> {
    const memoryId = await commitment(PR)
    await ownerPool.query('UPDATE commitments SET due_at = $1 WHERE memory_id = $2', [
      new Date(NOW.getTime() - 86_400_000),
      memoryId,
    ])
    return memoryId
  }
  const commitmentStatus = async (memoryId: string) =>
    (await ownerPool.query('SELECT status FROM commitments WHERE memory_id = $1', [memoryId]))
      .rows[0]?.status

  it('does not expire a commitment whose proposal is staged but not yet committed', async () => {
    const memoryId = await overdueCommitment()
    // Staging's own steps, parked before commit: guard, lock + eligibility, insert.
    const staging = holdOpen(userA, async (tx) => {
      await guardEvidenceStaging(tx, userA)
      expect((await readCommitmentForEvidence(tx, userA, memoryId))?.status).toBe('open')
      await insertEvidenceProposal(tx, userA, { memoryId, reference: PR, state: 'merged' }, NOW)
    })
    await staging.ready
    const sweep = track(dbSurfacingRepo.sweepCommitments(userA, NOW))
    await waitForLockWait({ locktype: ROW_LOCK, blockedBy: staging.pid })
    await assertPending(sweep, 'the sweep waits for the staging transaction')
    await staging.commit()
    expect((await sweep).expired).toBe(0)
    expect(await commitmentStatus(memoryId)).toBe('open')
    expect(await proposalCount(userA)).toBe(1)
  })

  it('refuses staging for a commitment the sweep expired first', async () => {
    const memoryId = await overdueCommitment()
    const sweep = holdOpen(userA, (tx) => sweepCommitments(tx, userA, NOW))
    expect((await sweep.ready).expired).toBe(1)
    const staging = track(stageEvidenceProposal(userA, body(memoryId, PR), NOW))
    await waitForLockWait({ locktype: ROW_LOCK, blockedBy: sweep.pid })
    await assertPending(staging, 'staging waits for the sweep transaction')
    await sweep.commit()
    expect((await refusal(staging)).code).toBe('commitment_not_open')
    expect(await proposalCount(userA)).toBe(0)
  })

  it('does not deadlock with a writer that locks the memory before the commitment', async () => {
    // Edge apply and archive lock the memory row, then update its commitment.
    // Staging must queue on the memory first, not hold the commitment row.
    const memoryId = await commitment(PR)
    const locked = gate()
    const proceed = gate()
    const writer = holdOpen(userA, async (tx) => {
      await lockMemoryThenTouchCommitment(tx, memoryId, locked, proceed)
    })
    await locked.opened
    const staging = track(stageEvidenceProposal(userA, body(memoryId, PR), NOW))
    await waitForLockWait({ locktype: ROW_LOCK, blockedBy: writer.pid })
    proceed.open()
    await writer.ready
    await writer.commit()
    expect((await staging).outcome).toBe('staged')
    expect(await proposalCount(userA)).toBe(1)
  })
})
