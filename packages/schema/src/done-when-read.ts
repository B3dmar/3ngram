// SPDX-License-Identifier: Apache-2.0
// Reading a commitment's done-condition back (issue #662, criterion 3).
//
// `briefing` commitment items, `get_memories` items and the REST memory detail
// (which `3ngram-hook commitments show` reads) carry `doneWhen`. The shipped
// schemas stay byte-identical (ADR-0011): each gets a composed successor here,
// and the MCP tools and the OpenAPI document move to it. Every composed node is marked
// open again (output-openness.ts), since a composition does not inherit the
// base's metadata.
//
// The value is read back as it was stored, never re-parsed into a reference:
// the write path (write.ts, done-when.ts) is the one place its shape is ruled.
import { z } from 'zod'
import { briefingSectionV2Schema } from './briefing-bounds.js'
import { MAX_DONE_WHEN_LENGTH } from './done-when.js'
import {
  getMemoriesItemSchema,
  getMemoriesOutputSchema,
  MAX_GET_MEMORIES_IDS,
} from './get-memories.js'
import { briefingCommitmentSchema } from './mcp.js'
import { OPEN_OUTPUT_META } from './output-openness.js'
import { memoryDetailSchema } from './rest.js'
import { briefingToolOutputV4Schema } from './retrieval-scope.js'

/** A stored done-condition as read back. */
const storedDoneWhenSchema = z.string().min(1).max(MAX_DONE_WHEN_LENGTH)

/**
 * A briefing commitment line plus its `doneWhen`: the explicit done-condition,
 * or null when none was set (never inferred from content).
 */
export const briefingCommitmentV2Schema = briefingCommitmentSchema
  .safeExtend({ doneWhen: storedDoneWhenSchema.nullable() })
  .meta(OPEN_OUTPUT_META)
export type BriefingCommitmentV2Output = z.infer<typeof briefingCommitmentV2Schema>

/**
 * `briefing` output V5: V4 (applied-scope echo, section refinements) with the
 * commitment and overdue sections carrying {@link briefingCommitmentV2Schema}.
 */
export const briefingToolOutputV5Schema = briefingToolOutputV4Schema
  .safeExtend({
    commitments: briefingSectionV2Schema(briefingCommitmentV2Schema).optional(),
    overdue: briefingSectionV2Schema(briefingCommitmentV2Schema).optional(),
  })
  .meta(OPEN_OUTPUT_META)
export type BriefingToolOutputV5 = z.infer<typeof briefingToolOutputV5Schema>

/**
 * A `get_memories` item plus `doneWhen`, present exactly when
 * `commitmentStatus` is (a memory carrying a commitment row): the
 * done-condition, or null when none was set.
 */
export const getMemoriesItemV2Schema = getMemoriesItemSchema
  .safeExtend({ doneWhen: storedDoneWhenSchema.nullable().optional() })
  .meta(OPEN_OUTPUT_META)
export type GetMemoriesItemV2Output = z.infer<typeof getMemoriesItemV2Schema>

/** `get_memories` output V2: V1's envelope and count refinement over V2 items. */
export const getMemoriesOutputV2Schema = getMemoriesOutputSchema
  .safeExtend({ memories: z.array(getMemoriesItemV2Schema).max(MAX_GET_MEMORIES_IDS) })
  .meta(OPEN_OUTPUT_META)
export type GetMemoriesOutputV2 = z.infer<typeof getMemoriesOutputV2Schema>

/**
 * GET /api/v1/memories/:id response V2: the detail plus `doneWhen`, present
 * exactly when `commitmentStatus` is, null when none was set.
 */
export const memoryDetailV2Schema = memoryDetailSchema.safeExtend({
  doneWhen: storedDoneWhenSchema.nullable().optional(),
})
export type MemoryDetailV2 = z.infer<typeof memoryDetailV2Schema>
