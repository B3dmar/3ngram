// SPDX-License-Identifier: Apache-2.0
// `review_proposals` V5: evidence resolution proposals (issue #662, criterion
// 10).
//
// A resolution proposal now has two sources. The session closer's carries the
// run and the judged probability, as before. The evidence checker's carries
// the `doneWhen` reference it checked, the done state it observed and when,
// and has no run or probability (done-when.ts). Both stay kind `resolution`:
// accepting either resolves the commitment, and accepting an evidence proposal
// records the evidence as the resolution reason.
//
// THE INPUT AND THE DESCRIPTION ARE UNCHANGED: accept and reject take a bare
// proposalId, as in V3 and V4. The OUTPUT changes only where a resolution
// record appears (the list's `resolutionProposals` and the two resolution
// decisions): the record becomes a union discriminated on `source`. A closer
// record is the shipped record plus `source: 'closer'`, so a reader compiled
// against V4 still finds every field it knew. V1 to V4 stay untouched
// (ADR-0011).
import { z } from 'zod'
import { commitmentStatusSchema } from './commitment.js'
import { proposalStatusSchema } from './consolidation.js'
import { evidenceDoneStateSchema, MAX_DONE_WHEN_LENGTH } from './done-when.js'
import { isoDateTime } from './iso-datetime.js'
import { OPEN_OUTPUT_META } from './output-openness.js'
import { resolutionProposalRecordSchema } from './review-resolution-proposals.js'
import { reviewProposalsOutputV4Schema } from './review-retention-proposals.js'

/** A closer resolution proposal: the shipped record, labelled with its source. */
export const closerResolutionProposalRecordSchema = resolutionProposalRecordSchema
  .safeExtend({ source: z.literal('closer') })
  .meta(OPEN_OUTPUT_META)

/**
 * An evidence resolution proposal: the commitment's memory id, the reference
 * checked (as stored; null only after account erasure cleared it), the done
 * state observed and when, and the lifecycle. No content: the reviewer reads
 * the commitment with `get_memories`.
 */
export const evidenceResolutionProposalRecordSchema = z
  .object({
    id: z.uuid(),
    memoryId: z.uuid(),
    source: z.literal('evidence'),
    evidenceReference: z.string().min(1).max(MAX_DONE_WHEN_LENGTH).nullable(),
    evidenceState: evidenceDoneStateSchema,
    evidenceObservedAt: isoDateTime(),
    status: proposalStatusSchema,
    decidedAt: isoDateTime().nullable(),
    createdAt: isoDateTime(),
  })
  .strict()
  .meta(OPEN_OUTPUT_META)

/** One resolution proposal of either source. */
export const resolutionProposalRecordV2Schema = z.discriminatedUnion('source', [
  closerResolutionProposalRecordSchema,
  evidenceResolutionProposalRecordSchema,
])
export type ResolutionProposalRecordV2Output = z.infer<typeof resolutionProposalRecordV2Schema>

const [
  listV4,
  rejectedEdge,
  appliedEdge,
  rejectedFact,
  appliedFact,
  _rejectedResolutionV4,
  _appliedResolutionV4,
  rejectedRetention,
  appliedRetention,
] = reviewProposalsOutputV4Schema.options

const resolutionProposalsV2 = {
  resolutionProposals: z.array(resolutionProposalRecordV2Schema).optional(),
}

/**
 * `review_proposals` V5 output: V4 with every resolution record widened to
 * {@link resolutionProposalRecordV2Schema}. Every V4 rule still holds (counts
 * match the arrays, an empty kind is omitted, `nextCursor` exactly when
 * `hasMore`), and the decision literals are the same.
 *
 * The list variant is V4's with `resolutionProposals` replaced. At runtime
 * `safeExtend` replaces a key and keeps the refinements (`extend` throws on a
 * refined object), but its parameter type only admits a narrower type for a
 * replaced key, and an evidence record is wider. So the generic is given
 * explicitly, which keeps the result's inferred type exact, and the argument
 * is cast to the parameter type. The unit tests pin the refinements.
 */
export const reviewProposalsOutputV5Schema = z.discriminatedUnion('action', [
  listV4
    .safeExtend<typeof resolutionProposalsV2>(resolutionProposalsV2 as never)
    .meta(OPEN_OUTPUT_META),
  rejectedEdge,
  appliedEdge,
  rejectedFact,
  appliedFact,
  z
    .object({
      action: z.literal('rejected_resolution'),
      proposal: resolutionProposalRecordV2Schema,
    })
    .strict()
    .meta(OPEN_OUTPUT_META),
  z
    .object({
      action: z.literal('applied_resolution'),
      proposal: resolutionProposalRecordV2Schema,
      // The commitment the accept resolved, and the status it now holds.
      commitmentId: z.uuid(),
      commitmentStatus: commitmentStatusSchema,
    })
    .strict()
    .meta(OPEN_OUTPUT_META),
  rejectedRetention,
  appliedRetention,
])
export type ReviewProposalsOutputV5 = z.infer<typeof reviewProposalsOutputV5Schema>
