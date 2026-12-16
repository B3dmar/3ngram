// SPDX-License-Identifier: Apache-2.0
// stageEvidenceProposal's conflict handling (issue #662, criterion 6). An
// insert that loses a unique index to a concurrent request reads the winner
// back; if the winner was decided before the read-back there is nothing to
// return, so eligibility is checked again and the insert retried, a bounded
// number of times. The interleaving cannot be constructed against Postgres
// (the read-back takes no lock to park on), so the db calls are mocked here and
// the database paths are integration tested in evidence-stage.int.test.ts.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const guardEvidenceStaging = vi.fn()
const readCommitmentForEvidence = vi.fn()
const readMemoryReference = vi.fn()
const findPendingResolutionProposal = vi.fn()
const findEvidenceProposal = vi.fn()
const insertEvidenceProposal = vi.fn()

vi.mock('@3ngram/db', () => ({
  CommitmentNotFoundError: class CommitmentNotFoundError extends Error {},
  // withTenant hands the callback a marker tx; the mocks ignore it.
  withTenant: (_userId: string, fn: (tx: unknown) => unknown) => fn('tx'),
  guardEvidenceStaging: (...args: unknown[]) => guardEvidenceStaging(...args),
  readCommitmentForEvidence: (...args: unknown[]) => readCommitmentForEvidence(...args),
  readMemoryReference: (...args: unknown[]) => readMemoryReference(...args),
  findPendingResolutionProposal: (...args: unknown[]) => findPendingResolutionProposal(...args),
  findEvidenceProposal: (...args: unknown[]) => findEvidenceProposal(...args),
  insertEvidenceProposal: (...args: unknown[]) => insertEvidenceProposal(...args),
}))

const { EvidenceStageRefusedError, stageEvidenceProposal } = await import(
  '../src/admin/evidence-proposals.js'
)

const USER = '01a28082-428b-7a6e-ac2e-28aa00c849d1'
const MEMORY_ID = '01a28082-428b-7a6e-ac2e-28aa00c849d4'
const PR = 'https://github.com/B3dmar/3ngram/pull/660'
const NOW = new Date('2026-12-16T12:00:00.000Z')
const BODY = {
  memoryId: MEMORY_ID,
  reference: PR,
  observedState: 'merged',
  observedAt: '2026-12-16T11:59:00.000Z',
} as const
const ROW = { id: 'p1', memoryId: MEMORY_ID, source: 'evidence', status: 'proposed' }
const OPEN = { status: 'open', doneWhen: PR }

beforeEach(() => {
  vi.clearAllMocks()
  findPendingResolutionProposal.mockResolvedValue(undefined)
  findEvidenceProposal.mockResolvedValue(undefined)
})

describe('stageEvidenceProposal conflict retry (issue #662)', () => {
  it('takes the erasure guard first, once, before any read', async () => {
    readCommitmentForEvidence.mockResolvedValue(OPEN)
    insertEvidenceProposal.mockResolvedValue(ROW)
    await stageEvidenceProposal(USER, BODY, NOW)
    expect(guardEvidenceStaging).toHaveBeenCalledOnce()
    expect(guardEvidenceStaging.mock.invocationCallOrder[0]).toBeLessThan(
      readCommitmentForEvidence.mock.invocationCallOrder[0] ?? 0,
    )
  })

  it('stages on retry when the conflicting proposal was decided before the read-back', async () => {
    readCommitmentForEvidence.mockResolvedValue(OPEN)
    insertEvidenceProposal.mockResolvedValueOnce(undefined).mockResolvedValueOnce(ROW)
    const result = await stageEvidenceProposal(USER, BODY, NOW)
    expect(result).toEqual({ outcome: 'staged', proposal: ROW })
    expect(insertEvidenceProposal).toHaveBeenCalledTimes(2)
    // Eligibility was checked again before the second insert.
    expect(readCommitmentForEvidence).toHaveBeenCalledTimes(2)
  })

  it('refuses on retry when the commitment was resolved meanwhile', async () => {
    readCommitmentForEvidence
      .mockResolvedValueOnce(OPEN)
      .mockResolvedValueOnce({ status: 'resolved', doneWhen: PR })
    insertEvidenceProposal.mockResolvedValue(undefined)
    const error = await stageEvidenceProposal(USER, BODY, NOW).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(EvidenceStageRefusedError)
    expect((error as InstanceType<typeof EvidenceStageRefusedError>).code).toBe(
      'commitment_not_open',
    )
    expect(insertEvidenceProposal).toHaveBeenCalledOnce()
  })

  it('returns the winner when the read-back finds it', async () => {
    readCommitmentForEvidence.mockResolvedValue(OPEN)
    insertEvidenceProposal.mockResolvedValue(undefined)
    const winner = { ...ROW, source: 'closer' }
    findPendingResolutionProposal.mockResolvedValueOnce(undefined).mockResolvedValueOnce(winner)
    expect(await stageEvidenceProposal(USER, BODY, NOW)).toEqual({
      outcome: 'pending',
      proposal: winner,
    })
    expect(insertEvidenceProposal).toHaveBeenCalledOnce()
  })

  it('returns the winner of the third conflict when it is still pending', async () => {
    readCommitmentForEvidence.mockResolvedValue(OPEN)
    insertEvidenceProposal.mockResolvedValue(undefined)
    const winner = { ...ROW, source: 'closer' }
    // Three pre-insert reads miss; the read after the third conflict finds it.
    findPendingResolutionProposal
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(winner)
    expect(await stageEvidenceProposal(USER, BODY, NOW)).toEqual({
      outcome: 'pending',
      proposal: winner,
    })
    expect(insertEvidenceProposal).toHaveBeenCalledTimes(3)
  })

  it('gives up after three conflicts instead of looping', async () => {
    readCommitmentForEvidence.mockResolvedValue(OPEN)
    insertEvidenceProposal.mockResolvedValue(undefined)
    await expect(stageEvidenceProposal(USER, BODY, NOW)).rejects.toThrow(
      'evidence proposal insert kept conflicting',
    )
    expect(insertEvidenceProposal).toHaveBeenCalledTimes(3)
  })
})
