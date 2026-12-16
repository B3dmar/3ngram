// SPDX-License-Identifier: Apache-2.0
// Stage an evidence resolution proposal (issue #662, criteria 4, 5 and 6): a
// local checker observed a commitment's `doneWhen` reference in its done state.
// The proposal waits for the owner in `review_proposals`; nothing here resolves
// a commitment.
//
// For a GitHub reference the observed state is the client's claim, which the
// server cannot check: the owner's review is the control. For a memory
// reference the server reads the memory itself and ignores the claim
// (`memoryReferenceVerdict`), and records its own observation time.
//
// One withTenant() transaction (hard rule 3). Observability (hard rule 6):
// nothing is logged here; errors carry fixed text, ids and codes only.
import {
  CommitmentNotFoundError,
  type EvidenceProposalKey,
  findEvidenceProposal,
  findPendingResolutionProposal,
  guardEvidenceStaging,
  insertEvidenceProposal,
  type MemoryReferenceRow,
  readCommitmentForEvidence,
  readMemoryReference,
  type TenantTx,
  withTenant,
} from '@3ngram/db'
import {
  DONE_STATE_BY_REFERENCE_KIND,
  type DoneWhenReference,
  EVIDENCE_OBSERVED_AT_MAX_SKEW_MS,
  type EvidenceRefusal,
  evidenceRefusalText,
  parseDoneWhen,
  type StageEvidenceProposalBody,
} from '@3ngram/schema'
import type { ResolutionProposalRecord } from './proposals.js'

/** Commitment states a proposal can still be accepted from. */
const PROPOSABLE_STATUSES: ReadonlySet<string> = new Set(['open', 'waiting'])

/** Insert attempts: a conflict can only repeat while concurrent proposals keep being decided. */
const STAGE_ATTEMPTS = 3

/** The server refused to stage; `code` says why, the message is fixed text. */
export class EvidenceStageRefusedError extends Error {
  readonly code: EvidenceRefusal
  /** The successor's memory id, for `target_superseded` when one is recorded. */
  readonly successorId: string | undefined
  constructor(code: EvidenceRefusal, successorId?: string) {
    super(evidenceRefusalText(code, successorId))
    this.name = 'EvidenceStageRefusedError'
    this.code = code
    this.successorId = successorId
  }
}

/** Whether a memory reference is done, as the server reads it. */
export type MemoryReferenceVerdict = { done: true } | { done: false; supersededBy: string | null }

/**
 * Map the server's read of a memory reference to done or not done.
 *
 * - Superseded or updated by `revise` (a successor edge points at it): not
 *   done, and the successor is reported so the owner can point `doneWhen` at it.
 * - A commitment: done when its commitment row is `resolved`. Open, waiting
 *   and expired are not done.
 * - A blocker: done when `resolve` archived it, which also closes `valid_to`.
 *   A blocker archived by the archive route keeps `valid_to` open: not done.
 * - Anything else, including a missing memory: not done.
 */
export function memoryReferenceVerdict(
  read: MemoryReferenceRow | undefined,
): MemoryReferenceVerdict {
  if (read === undefined) return { done: false, supersededBy: null }
  if (read.successorId !== null) return { done: false, supersededBy: read.successorId }
  if (read.memoryType === 'commitment' && read.commitmentStatus === 'resolved') {
    return { done: true }
  }
  if (read.memoryType === 'blocker' && read.status === 'archived' && read.closed) {
    return { done: true }
  }
  return { done: false, supersededBy: null }
}

/** What the staging route did, with the proposal it concerns. */
export type StageEvidenceOutcome =
  | { outcome: 'staged'; proposal: ResolutionProposalRecord }
  | { outcome: 'pending'; proposal: ResolutionProposalRecord }
  | { outcome: 'decided'; proposal: ResolutionProposalRecord }

/**
 * Stage an evidence proposal for one commitment, or say why not.
 *
 * Refuses (EvidenceStageRefusedError) unless the commitment is open or waiting,
 * its `doneWhen` equals the reference, the observation is not more than five
 * minutes ahead of `now`, and, for a memory reference, the memory is done. A
 * memory id with no commitment in this account is CommitmentNotFoundError.
 *
 * Then, in order: a pending proposal of either source is returned and nothing
 * is staged; an evidence proposal staged before for the same (commitment,
 * reference, state) is returned, decided, and never staged again; otherwise one
 * is staged. A concurrent request that wins either unique index is read back;
 * if it was decided before the read-back, eligibility is checked again and the
 * insert retried. An account erased in flight is AccountDeletedError.
 */
export async function stageEvidenceProposal(
  userId: string,
  input: StageEvidenceProposalBody,
  now: Date = new Date(),
): Promise<StageEvidenceOutcome> {
  const claimedAt = new Date(input.observedAt)
  if (claimedAt.getTime() > now.getTime() + EVIDENCE_OBSERVED_AT_MAX_SKEW_MS) {
    throw new EvidenceStageRefusedError('observed_in_future')
  }
  const reference = parseDoneWhen(input.reference)
  // Unreachable after the body schema; kept so a bad caller is refused, not staged.
  if (reference === null) throw new EvidenceStageRefusedError('reference_mismatch')

  return withTenant(userId, async (tx) => {
    // FIRST statement (lock order: account-lifecycle before every other lock),
    // so the reference this copies can never land after an erasure.
    await guardEvidenceStaging(tx, userId)
    const state = DONE_STATE_BY_REFERENCE_KIND[reference.kind]
    const key: EvidenceProposalKey = { memoryId: input.memoryId, reference: input.reference, state }
    // A conflict whose winner was decided before the read-back leaves nothing to
    // return: check eligibility again and retry, a bounded number of times.
    for (let attempt = 0; attempt < STAGE_ATTEMPTS; attempt++) {
      const observedAt = await eligibleObservation(tx, userId, input, reference, claimedAt, now)
      const existing = await settled(tx, userId, key)
      if (existing !== undefined) return existing
      const staged = await insertEvidenceProposal(tx, userId, key, observedAt)
      if (staged !== undefined) return { outcome: 'staged', proposal: staged }
    }
    // The last conflict's winner may still be there to return.
    const last = await settled(tx, userId, key)
    if (last !== undefined) return last
    throw new Error('evidence proposal insert kept conflicting with no proposal to return')
  })
}

/**
 * Refuse unless the commitment may take this observation; return the time to
 * record: the claim for a GitHub reference, the server's own for a memory one.
 */
async function eligibleObservation(
  tx: TenantTx,
  userId: string,
  input: StageEvidenceProposalBody,
  reference: DoneWhenReference,
  claimedAt: Date,
  now: Date,
): Promise<Date> {
  const commitment = await readCommitmentForEvidence(tx, userId, input.memoryId)
  if (commitment === undefined) throw new CommitmentNotFoundError(input.memoryId, 'memory')
  if (!PROPOSABLE_STATUSES.has(commitment.status)) {
    throw new EvidenceStageRefusedError('commitment_not_open')
  }
  if (commitment.doneWhen !== input.reference) {
    throw new EvidenceStageRefusedError('reference_mismatch')
  }
  if (reference.kind !== 'memory') return claimedAt
  const verdict = memoryReferenceVerdict(await readMemoryReference(tx, userId, reference.memoryId))
  if (!verdict.done) {
    throw verdict.supersededBy === null
      ? new EvidenceStageRefusedError('target_not_done')
      : new EvidenceStageRefusedError('target_superseded', verdict.supersededBy)
  }
  return now
}

/** A pending proposal for the commitment, else this key's earlier proposal. */
async function settled(
  tx: TenantTx,
  userId: string,
  key: EvidenceProposalKey,
): Promise<StageEvidenceOutcome | undefined> {
  const pending = await findPendingResolutionProposal(tx, userId, key.memoryId)
  if (pending !== undefined) return { outcome: 'pending', proposal: pending }
  const earlier = await findEvidenceProposal(tx, userId, key)
  if (earlier === undefined) return undefined
  return { outcome: earlier.status === 'proposed' ? 'pending' : 'decided', proposal: earlier }
}
