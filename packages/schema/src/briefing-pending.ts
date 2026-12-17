// SPDX-License-Identifier: Apache-2.0
// What waits for review, in the briefing (issue #662, criteria 11 and 12).
//
// `pendingProposals` counts the proposals `review_proposals` would list as
// pending, by kind, account-wide as that tool lists them. Each count comes from
// one bounded query and saturates at MAX_PENDING_PROPOSAL_COUNT: a count at the
// cap means at least that many.
//
// An overdue commitment whose `doneWhen` evidence has a pending resolution
// proposal carries `pendingResolution`: the reference checked, the state
// observed and when. The expiry sweep leaves such a commitment alone, so it
// waits here for review instead of expiring unseen.
//
// The shipped V5 stays byte-identical (ADR-0011): V6 is a composed successor,
// every composed node marked open again (output-openness.ts).
import { z } from 'zod'
import { briefingSectionV2Schema } from './briefing-bounds.js'
import { evidenceDoneStateSchema, MAX_DONE_WHEN_LENGTH } from './done-when.js'
import { briefingCommitmentV2Schema, briefingToolOutputV5Schema } from './done-when-read.js'
import { isoDateTime } from './iso-datetime.js'
import { OPEN_OUTPUT_META } from './output-openness.js'

/** The ceiling each pending count saturates at. */
export const MAX_PENDING_PROPOSAL_COUNT = 1000

const pendingCount = z.number().int().min(0).max(MAX_PENDING_PROPOSAL_COUNT)

/** Pending proposals by kind, as `review_proposals` lists them. */
export const pendingProposalCountsSchema = z
  .object({
    edge: pendingCount,
    fact: pendingCount,
    resolution: pendingCount,
    retention: pendingCount,
  })
  .strict()
  .meta(OPEN_OUTPUT_META)
export type PendingProposalCounts = z.infer<typeof pendingProposalCountsSchema>

/** The pending evidence proposal an overdue commitment waits on. */
export const pendingResolutionSchema = z
  .object({
    /** The `doneWhen` reference checked; null only once account erasure cleared it. */
    reference: z.string().min(1).max(MAX_DONE_WHEN_LENGTH).nullable(),
    observedState: evidenceDoneStateSchema,
    observedAt: isoDateTime(),
  })
  .strict()
  .meta(OPEN_OUTPUT_META)
export type PendingResolution = z.infer<typeof pendingResolutionSchema>

/** An overdue commitment line: V2 plus `pendingResolution` when evidence waits. */
export const briefingOverdueCommitmentSchema = briefingCommitmentV2Schema
  .safeExtend({ pendingResolution: pendingResolutionSchema.optional() })
  .meta(OPEN_OUTPUT_META)
export type BriefingOverdueCommitmentOutput = z.infer<typeof briefingOverdueCommitmentSchema>

/**
 * `briefing` output V6: V5 with `pendingProposals` and the overdue section
 * carrying {@link briefingOverdueCommitmentSchema}.
 */
export const briefingToolOutputV6Schema = briefingToolOutputV5Schema
  .safeExtend({
    overdue: briefingSectionV2Schema(briefingOverdueCommitmentSchema).optional(),
    pendingProposals: pendingProposalCountsSchema,
  })
  .meta(OPEN_OUTPUT_META)
export type BriefingToolOutputV6 = z.infer<typeof briefingToolOutputV6Schema>
