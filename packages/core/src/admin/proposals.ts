// SPDX-License-Identifier: Apache-2.0
// review_proposals policy surface — the human-in-the-loop side of background
// consolidation. apps -> core -> db
// (hard rule 5): thin policy over the db read/reject helpers, wrapping every
// access in withTenant() (hard rule 3) and re-exporting the typed db errors.
//
// ACCEPT: applyProposal materializes the proposed
// typed edge and, for a supersedes/updates edge, closes the predecessor's validity
// per docs/concepts/memory-model.mdx append-and-supersede — a DEDICATED path (NOT reviseMemory: there is
// no successor memory to append), all in one withTenant tx (db proposals-apply.ts).
import {
  type AppliedFactProposal,
  type AppliedProposalRow,
  acceptRetentionProposal,
  applyFactProposal as applyFactProposalDb,
  applyProposal as applyProposalDb,
  decideResolutionProposal,
  decideRetentionProposal,
  type FactProposalRow,
  listFactProposals as listFactProposalsDb,
  listProposals as listProposalsDb,
  ProposalNotFoundError,
  type ProposalRow,
  type ResolutionProposalRow,
  type RetentionProposalRow,
  rejectFactProposal as rejectFactProposalDb,
  rejectProposal as rejectProposalDb,
  reopenResolutionProposal,
  withTenant,
} from '@3ngram/db'
import { type ActorKind, type CommitmentStatus, evidenceResolutionReason } from '@3ngram/schema'
import { resolveCommitmentByMemoryId } from '../write/commitments.js'

export {
  type AppliedProposalRow,
  EpisodicSupersessionError,
  FactProposalSourceNotLiveError,
  ProposalNotFoundError,
  RetentionProposalNotApplicableError,
  SuccessorNotLiveError,
} from '@3ngram/db'

/** A consolidation-proposal record returned to a transport. */
export type ProposalRecord = ProposalRow

/** An extracted-fact proposal record returned to a transport. */
export type FactProposalRecord = FactProposalRow

/**
 * A resolution proposal record returned to a transport: the closer's mid band
 * (issue #229) or an evidence check's observed done state (issue #662).
 */
export type ResolutionProposalRecord = ResolutionProposalRow

/** A retention proposal record (the forgetting pass) returned to a transport. */
export type RetentionProposalRecord = RetentionProposalRow

/**
 * List-mode query: optional status filter + a bounded window (caller defaults
 * it). `status` admits `undefined` explicitly (exactOptionalPropertyTypes) so a
 * transport can forward an absent filter without a conditional object build.
 */
export interface ProposalsListQuery {
  status?: string | undefined
  limit: number
}

/** List the tenant's proposals (most-recent first), bounded. Runs under withTenant/RLS. */
export function listProposals(
  userId: string,
  query: ProposalsListQuery,
): Promise<ProposalRecord[]> {
  // Build the db query without an undefined `status` key (exactOptionalPropertyTypes):
  // omit the filter entirely when absent so listProposalsDb lists all statuses.
  const dbQuery =
    query.status === undefined
      ? { limit: query.limit }
      : { status: query.status, limit: query.limit }
  return withTenant(userId, (tx) => listProposalsDb(tx, userId, dbQuery))
}

/**
 * Reject an open proposal (proposed -> rejected, an UPDATE — append-only grant).
 * Already-decided or missing -> ProposalNotFoundError. Runs under withTenant/RLS.
 */
export function rejectProposal(userId: string, proposalId: string): Promise<ProposalRecord> {
  return withTenant(userId, (tx) => rejectProposalDb(tx, userId, proposalId))
}

/**
 * Apply (accept) an open proposal: in ONE withTenant tx, materialize the proposed
 * typed edge (from_id -> to_id, edge_type) and — for a supersedes/updates edge —
 * close the predecessor (to_id, per the load-bearing edge convention) bi-temporal
 * validity (valid_to = now, content NEVER touched, docs/concepts/memory-model.mdx) plus an audit
 * `supersede` event, then mark the proposal applied + decided_at. A DEDICATED
 * path, not reviseMemory: there is no successor memory to append. An event-type
 * supersedes/updates proposal is refused (EpisodicSupersessionError, docs/concepts/memory-model.mdx "Consolidation is advisory"),
 * and a fresh supersedes/updates apply whose proposed SUCCESSOR (from_id) is no
 * longer live is refused too (SuccessorNotLiveError — the proposal went stale
 * while queued and must be re-proposed against the live successor chain; it
 * stays `proposed` for the existing reject path). Already-decided or missing ->
 * ProposalNotFoundError (no double-apply). Runs under withTenant/RLS.
 */
export function applyProposal(
  userId: string,
  proposalId: string,
  actorKind: ActorKind,
): Promise<AppliedProposalRow> {
  return withTenant(userId, (tx) => applyProposalDb(tx, userId, proposalId, actorKind))
}

/** Both proposal kinds for one tenant, each bounded by the SAME per-source limit. */
export interface AllProposals {
  proposals: ProposalRecord[]
  factProposals: FactProposalRecord[]
}

/**
 * List BOTH proposal kinds for the tenant, most-recent first within each.
 *
 * `limit` is PER SOURCE, not a shared budget: the two kinds are independent
 * review queues, and splitting one budget across them would let a burst of
 * extracted facts hide every edge proposal (or the reverse) instead of showing
 * a bounded window of each. The caller still gets at most 2 x limit records, so
 * the no-firehose rule holds.
 *
 * One withTenant transaction covers both reads, so the two lists are a
 * consistent snapshot rather than two round-trips a decision could land between.
 *
 * No longer called by a transport: the MCP list pages BOTH kinds to
 * completion through `listProposalsPage` (proposals-page.ts, issue #320),
 * which replaces a bounded window with a walk that can prove nothing was left
 * unseen. Kept because it is a published export.
 *
 * @deprecated Use `listProposalsPage` (issue #320), which pages both kinds to
 * completion with a cursor.
 */
export function listAllProposals(userId: string, query: ProposalsListQuery): Promise<AllProposals> {
  const dbQuery =
    query.status === undefined
      ? { limit: query.limit }
      : { status: query.status, limit: query.limit }
  return withTenant(userId, async (tx) => ({
    proposals: await listProposalsDb(tx, userId, dbQuery),
    factProposals: await listFactProposalsDb(tx, userId, dbQuery),
  }))
}

/**
 * The outcome of deciding a proposal whose KIND the caller did not state.
 * `kind` tells the transport which output variant to build; `factId` is present
 * only when applying a fact proposal materialized one.
 */
export type DecidedProposal =
  | { kind: 'edge'; proposal: ProposalRecord }
  | { kind: 'edge_applied'; proposal: AppliedProposalRow }
  | { kind: 'fact'; proposal: FactProposalRecord }
  | { kind: 'fact_applied'; proposal: FactProposalRecord; factId: string }
  | { kind: 'resolution'; proposal: ResolutionProposalRecord }
  | {
      kind: 'resolution_applied'
      proposal: ResolutionProposalRecord
      commitmentId: string
      commitmentStatus: CommitmentStatus
    }
  | { kind: 'retention'; proposal: RetentionProposalRecord }
  | { kind: 'retention_applied'; proposal: RetentionProposalRecord }

/**
 * Probe the edge table, then the fact table, then the resolution table, and
 * report not-found only after EVERY probe misses.
 *
 * The id alone is enough to disambiguate: both tables key on uuidv7, so an id
 * that exists in one cannot collide with the other and a hit is unambiguous.
 * That is what lets accept/reject keep their shipped single-id input instead of
 * making every caller state which kind it holds.
 *
 * The probe is ordered edge-first because edge proposals are the shipped,
 * higher-volume kind; the fact lookup is only reached when the first misses.
 * A ProposalNotFoundError from the FIRST probe is a "not this kind" signal, not
 * a failure — only the second one propagates.
 */
async function decideAnyKind<T>(...probes: readonly (() => Promise<T>)[]): Promise<T> {
  let missed: ProposalNotFoundError | undefined
  for (const probe of probes) {
    try {
      return await probe()
    } catch (error) {
      if (!(error instanceof ProposalNotFoundError)) throw error
      missed = error
    }
  }
  // Every probe missed; the last miss carries the caller's id.
  throw missed ?? new Error('decideAnyKind needs at least one probe')
}

/**
 * Accept a resolution proposal (issue #229): CLAIM the proposal first
 * (proposed -> applied, a compare-and-set), then resolve its commitment as the
 * reviewer through the shipped FSM-checked transition — commitment-only, so a
 * memory without a commitment is refused, never archived. Claiming first is what
 * makes accept and reject race cleanly: exactly one of them wins the CAS, and the
 * loser gets ProposalNotFoundError having written nothing. If the transition then
 * fails (the commitment expired meanwhile, or it is gone), the claim is undone
 * (applied -> proposed) and the error propagates, so the proposal stays open for
 * a reviewer to reject. A crash between the claim and the transition leaves an
 * `applied` proposal over an unresolved commitment, which the audit trail shows
 * as a decision with no `resolve` event. Not atomic, because the transition owns
 * its own transaction and lock order (packages/db commitments.ts).
 */
async function acceptResolutionProposal(
  userId: string,
  proposalId: string,
  actorKind: ActorKind,
): Promise<DecidedProposal> {
  const proposal = await withTenant(userId, (tx) =>
    decideResolutionProposal(tx, userId, proposalId, 'applied'),
  )
  let resolved: { id: string; status: CommitmentStatus }
  try {
    resolved = await resolveCommitmentByMemoryId(
      userId,
      proposal.memoryId,
      actorKind,
      { proposalKind: 'resolution', proposalId },
      evidenceReason(proposal),
    )
  } catch (error) {
    await withTenant(userId, (tx) => reopenResolutionProposal(tx, userId, proposalId))
    throw error
  }
  return {
    kind: 'resolution_applied',
    proposal,
    commitmentId: resolved.id,
    commitmentStatus: resolved.status,
  }
}

/**
 * The resolution reason an accepted EVIDENCE proposal records (issue #662), for
 * example `PR B3dmar/3ngram#660 merged 2026-12-16`; none for a closer proposal.
 * The reason is memory content: it is stored with the resolve event and never
 * logged (hard rule 6).
 */
function evidenceReason(proposal: ResolutionProposalRecord): string | undefined {
  if (
    proposal.source !== 'evidence' ||
    proposal.evidenceState === null ||
    proposal.evidenceObservedAt === null
  ) {
    return undefined
  }
  return (
    evidenceResolutionReason(
      proposal.evidenceReference,
      proposal.evidenceState,
      proposal.evidenceObservedAt,
    ) ?? undefined
  )
}

/**
 * Reject an open proposal of ANY kind (proposed -> rejected). Missing or
 * already-decided in every table -> ProposalNotFoundError. Runs under
 * withTenant/RLS, which is also what makes a cross-tenant id indistinguishable
 * from a missing one.
 */
export function rejectProposalAnyKind(
  userId: string,
  proposalId: string,
): Promise<DecidedProposal> {
  return decideAnyKind<DecidedProposal>(
    async () => ({
      kind: 'edge',
      proposal: await withTenant(userId, (tx) => rejectProposalDb(tx, userId, proposalId)),
    }),
    async () => ({
      kind: 'fact',
      proposal: await withTenant(userId, (tx) => rejectFactProposalDb(tx, userId, proposalId)),
    }),
    async () => ({
      kind: 'resolution',
      proposal: await withTenant(userId, (tx) =>
        decideResolutionProposal(tx, userId, proposalId, 'rejected'),
      ),
    }),
    async () => ({
      kind: 'retention',
      proposal: await withTenant(userId, (tx) =>
        decideRetentionProposal(tx, userId, proposalId, 'rejected'),
      ),
    }),
  )
}

/**
 * Accept an open proposal of ANY kind. An edge proposal materializes its
 * typed edge (and closes the predecessor for a supersedes/updates edge); a fact
 * proposal writes the fact it proposed and returns its id; a resolution proposal
 * resolves its commitment as the reviewer; a retention proposal applies its
 * verdict as the reviewer (archive, supersede, or a conflict review), in one
 * transaction with its claim. Missing or already-decided in every table ->
 * ProposalNotFoundError.
 */
export function acceptProposalAnyKind(
  userId: string,
  proposalId: string,
  actorKind: ActorKind,
): Promise<DecidedProposal> {
  return decideAnyKind<DecidedProposal>(
    async () => ({
      kind: 'edge_applied',
      proposal: await withTenant(userId, (tx) =>
        applyProposalDb(tx, userId, proposalId, actorKind),
      ),
    }),
    async () => {
      const applied: AppliedFactProposal = await withTenant(userId, (tx) =>
        applyFactProposalDb(tx, userId, proposalId),
      )
      return { kind: 'fact_applied', proposal: applied.proposal, factId: applied.factId }
    },
    () => acceptResolutionProposal(userId, proposalId, actorKind),
    async () => ({
      kind: 'retention_applied',
      proposal: await withTenant(userId, (tx) =>
        acceptRetentionProposal(tx, userId, proposalId, actorKind),
      ),
    }),
  )
}
