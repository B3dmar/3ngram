// SPDX-License-Identifier: Apache-2.0
// The evidence staging route, POST /api/v1/resolution-proposals/evidence
// (issue #662, criteria 5 and 6). A local checker that observed a commitment's
// `doneWhen` reference in its done state asks the server to stage a resolution
// proposal; the owner accepts or rejects it in `review_proposals`. Nothing here
// resolves a commitment.
//
// The body is parsed whole and strict: an unknown key is a 400. The observed
// state must be the reference kind's one done state (DONE_STATE_BY_REFERENCE_KIND):
// a PR is `merged`, an issue `completed`, a memory `resolved`. Whether the
// observation is in the future needs a clock, so core checks it, against
// EVIDENCE_OBSERVED_AT_MAX_SKEW_MS.
import { z } from 'zod'
import {
  DONE_STATE_BY_REFERENCE_KIND,
  doneWhenSchema,
  evidenceDoneStateSchema,
  parseDoneWhen,
} from './done-when.js'
import { isoDateTime } from './iso-datetime.js'
import { exceedsFractionalSecondPrecision } from './recorded-range.js'
import {
  evidenceResolutionProposalRecordSchema,
  resolutionProposalRecordV2Schema,
} from './review-evidence-proposals.js'

/** How far ahead of the server clock an observation may be: five minutes of skew. */
export const EVIDENCE_OBSERVED_AT_MAX_SKEW_MS = 5 * 60 * 1000

/** Millisecond precision: a finer instant would be truncated on storage. */
const MAX_OBSERVED_AT_FRACTION_DIGITS = 3

const REFERENCE_KIND_LABEL = {
  github_pull: 'a pull request',
  github_issue: 'an issue',
  memory: 'a memory',
} as const

/** Body of POST /api/v1/resolution-proposals/evidence. */
export const stageEvidenceProposalBodySchema = z
  .object({
    /** The commitment's memory id. */
    memoryId: z.uuid(),
    /** The reference checked: the commitment's current `doneWhen`, verbatim. */
    reference: doneWhenSchema,
    observedState: evidenceDoneStateSchema,
    observedAt: isoDateTime().refine(
      (value) => !exceedsFractionalSecondPrecision(value, MAX_OBSERVED_AT_FRACTION_DIGITS),
      { message: 'use at most 3 fractional-second digits (millisecond precision)' },
    ),
  })
  .strict()
  .superRefine((body, ctx) => {
    const reference = parseDoneWhen(body.reference)
    if (reference === null) return
    const expected = DONE_STATE_BY_REFERENCE_KIND[reference.kind]
    if (body.observedState !== expected) {
      ctx.addIssue({
        code: 'custom',
        path: ['observedState'],
        message: `${REFERENCE_KIND_LABEL[reference.kind]} reference is done only as ${expected}`,
      })
    }
  })
export type StageEvidenceProposalBody = z.infer<typeof stageEvidenceProposalBodySchema>

/**
 * What the route did. `staged`: a new evidence proposal (201). `pending`: the
 * commitment already had a pending resolution proposal, of either source, and
 * nothing was staged. `decided`: this (commitment, reference, state) was
 * proposed before and decided, so it is never staged again.
 */
export const stageEvidenceProposalResponseSchema = z.discriminatedUnion('outcome', [
  z
    .object({ outcome: z.literal('staged'), proposal: evidenceResolutionProposalRecordSchema })
    .strict(),
  z.object({ outcome: z.literal('pending'), proposal: resolutionProposalRecordV2Schema }).strict(),
  z
    .object({ outcome: z.literal('decided'), proposal: evidenceResolutionProposalRecordSchema })
    .strict(),
])
export type StageEvidenceProposalResponse = z.infer<typeof stageEvidenceProposalResponseSchema>

/** Why the server refused to stage: a 409, except `observed_in_future`, a 400. */
export const evidenceRefusalSchema = z.enum([
  'commitment_not_open',
  'reference_mismatch',
  'target_not_done',
  'target_superseded',
  'observed_in_future',
])
export type EvidenceRefusal = z.infer<typeof evidenceRefusalSchema>

/**
 * The fixed refusal text a client sees. It names no content: the only value is
 * the successor's memory id, an id, for a superseded memory reference.
 */
export function evidenceRefusalText(code: EvidenceRefusal, successorId?: string): string {
  switch (code) {
    case 'commitment_not_open':
      return 'the commitment is not open or waiting'
    case 'reference_mismatch':
      return "the reference is not the commitment's current doneWhen"
    case 'target_not_done':
      return 'the memory doneWhen names is not done: a resolved commitment or a resolved blocker is'
    case 'target_superseded':
      return `the memory doneWhen names was superseded${successorId === undefined ? '' : ` by ${successorId}`}; point doneWhen at its successor`
    case 'observed_in_future':
      return 'observedAt is more than five minutes after the server clock'
  }
}
