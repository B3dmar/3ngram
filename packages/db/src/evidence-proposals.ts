// SPDX-License-Identifier: Apache-2.0
// Reads and the insert behind the evidence staging route (issue #662, criteria
// 5 and 6). SQL ONLY (hard rule 5): whether a commitment may be proposed, and
// whether a memory reference is done, are policy in packages/core.
//
// Every query runs inside the caller's withTenant() transaction AND binds the
// caller's user_id (the fact-proposals.ts discipline), so another tenant's
// commitment or memory is a plain miss.
//
// Observability (hard rule 6): this module logs nothing. The reference is a
// copy of the commitment's user-declared `doneWhen`: returned to its owner,
// never logged.
import type { EvidenceDoneState } from '@3ngram/schema'
import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import type { TenantTx } from './client.js'
import { guardSessionMutation } from './credential-guard.js'
import { RESOLUTION_PROPOSAL_COLUMNS, type ResolutionProposalRow } from './resolution-proposals.js'
import { commitments, memories, memoryEdges, resolutionProposals } from './schema/memory.js'

/**
 * The FIRST statement of a staging transaction. A proposal copies `doneWhen`
 * into `evidence_reference`, user content that account erasure clears
 * (account-delete.ts). Taking the account-lifecycle lock in shared mode and
 * re-checking the tombstone under it orders this transaction against an
 * erasure: one that already ran makes this throw AccountDeletedError, and one
 * that starts later waits until this commits, then clears what it wrote.
 */
export async function guardEvidenceStaging(tx: TenantTx, userId: string): Promise<void> {
  await guardSessionMutation(tx, userId)
}

/** The commitment a staging request names: its FSM status and current `doneWhen`. */
export interface EvidenceCommitmentRow {
  status: string
  doneWhen: string | null
}

/**
 * The commitment riding `memoryId` in this account, or undefined. The row is
 * LOCKED (`FOR UPDATE`) until commit (issue #713): the expiry sweep takes the
 * same row lock, so a commitment read open here cannot be expired before the
 * proposal that follows is committed, and one the sweep expired first is read
 * as `expired` once this waits. Take it AFTER `guardEvidenceStaging`.
 *
 * Lock order: account-lifecycle, then the memory row (`FOR KEY SHARE`), then the
 * commitment row. Edge apply and archive lock the memory first and the
 * commitment second, so locking the commitment first would deadlock against
 * them (the proposal insert takes a key share on the memory via its FK anyway).
 * KEY SHARE is the weakest mode that still queues behind their `FOR UPDATE`.
 * It does not wait behind revise's NO KEY UPDATE (SHARE would, needlessly), and
 * FOR UPDATE would cycle with the event inserts in `transitionCommitment` and the
 * sweep, which take a key share on the memory while holding the commitment.
 */
export async function readCommitmentForEvidence(
  tx: TenantTx,
  userId: string,
  memoryId: string,
): Promise<EvidenceCommitmentRow | undefined> {
  await tx
    .select({ id: memories.id })
    .from(memories)
    .where(and(eq(memories.userId, userId), eq(memories.id, memoryId)))
    .for('key share')
  const [row] = await tx
    .select({ status: commitments.status, doneWhen: commitments.doneWhen })
    .from(commitments)
    .where(and(eq(commitments.userId, userId), eq(commitments.memoryId, memoryId)))
    .limit(1)
    .for('update')
  return row
}

/**
 * What the server reads of a memory `doneWhen` names, to decide whether it is
 * done (core's `memoryReferenceVerdict`). Only a commitment or blocker can be a
 * target; any other type, another tenant's id or a missing id is undefined.
 */
export interface MemoryReferenceRow {
  memoryType: string
  /** `active` or `archived`. */
  status: string
  /** `valid_to` is set: revise superseded it, or resolve archived a blocker. */
  closed: boolean
  /** The commitment row on this memory id, if one is still there. */
  commitmentStatus: string | null
  /** The newest memory that superseded or updated this one, if any. */
  successorId: string | null
}

const REFERENCE_TARGET_TYPES = ['commitment', 'blocker'] as const
const REVISION_EDGE_TYPES = ['supersedes', 'updates'] as const

/** Read the memory a memory-id `doneWhen` names, in one query. */
export async function readMemoryReference(
  tx: TenantTx,
  userId: string,
  targetId: string,
): Promise<MemoryReferenceRow | undefined> {
  const successor = tx
    .select({ id: memoryEdges.fromId })
    .from(memoryEdges)
    .where(
      and(
        eq(memoryEdges.userId, userId),
        eq(memoryEdges.toId, targetId),
        inArray(memoryEdges.edgeType, [...REVISION_EDGE_TYPES]),
      ),
    )
    .orderBy(desc(memoryEdges.createdAt), desc(memoryEdges.id))
    .limit(1)
  const [row] = await tx
    .select({
      memoryType: memories.memoryType,
      status: memories.status,
      closed: sql<boolean>`${memories.validTo} IS NOT NULL`,
      commitmentStatus: commitments.status,
      successorId: sql<string | null>`(${successor})`,
    })
    .from(memories)
    .leftJoin(
      commitments,
      and(eq(commitments.userId, memories.userId), eq(commitments.memoryId, memories.id)),
    )
    .where(
      and(
        eq(memories.userId, userId),
        eq(memories.id, targetId),
        inArray(memories.memoryType, [...REFERENCE_TARGET_TYPES]),
      ),
    )
    .limit(1)
  return row
}

/** The commitment's pending resolution proposal, of either source, if any. */
export async function findPendingResolutionProposal(
  tx: TenantTx,
  userId: string,
  memoryId: string,
): Promise<ResolutionProposalRow | undefined> {
  const [row] = await tx
    .select(RESOLUTION_PROPOSAL_COLUMNS)
    .from(resolutionProposals)
    .where(
      and(
        eq(resolutionProposals.userId, userId),
        eq(resolutionProposals.memoryId, memoryId),
        eq(resolutionProposals.status, 'proposed'),
      ),
    )
    .limit(1)
  return row
}

/** One evidence observation: the key `resolution_proposals_evidence_uq` holds. */
export interface EvidenceProposalKey {
  memoryId: string
  reference: string
  state: EvidenceDoneState
}

/** The evidence proposal staged for this exact key before, in any status. */
export async function findEvidenceProposal(
  tx: TenantTx,
  userId: string,
  key: EvidenceProposalKey,
): Promise<ResolutionProposalRow | undefined> {
  const [row] = await tx
    .select(RESOLUTION_PROPOSAL_COLUMNS)
    .from(resolutionProposals)
    .where(
      and(
        eq(resolutionProposals.userId, userId),
        eq(resolutionProposals.memoryId, key.memoryId),
        eq(resolutionProposals.source, 'evidence'),
        eq(resolutionProposals.evidenceReference, key.reference),
        eq(resolutionProposals.evidenceState, key.state),
      ),
    )
    .limit(1)
  return row
}

/**
 * Stage one evidence proposal. The target-less ON CONFLICT DO NOTHING covers
 * both unique indexes that apply: one pending proposal per commitment
 * (`resolution_proposals_open_idx`) and one evidence proposal per
 * (commitment, reference, state) ever (`resolution_proposals_evidence_uq`).
 * Undefined when either held, so a concurrent request staged first.
 */
export async function insertEvidenceProposal(
  tx: TenantTx,
  userId: string,
  key: EvidenceProposalKey,
  observedAt: Date,
): Promise<ResolutionProposalRow | undefined> {
  const [row] = await tx
    .insert(resolutionProposals)
    .values({
      userId,
      memoryId: key.memoryId,
      source: 'evidence',
      evidenceReference: key.reference,
      evidenceState: key.state,
      evidenceObservedAt: observedAt,
      status: 'proposed',
    })
    .onConflictDoNothing()
    .returning(RESOLUTION_PROPOSAL_COLUMNS)
  return row
}
