// SPDX-License-Identifier: Apache-2.0
// The commitments a local evidence check reads (issue #662, criterion 8).
//
// `GET /api/v1/commitments/done-when` lists the caller's open and waiting
// commitments that have a `doneWhen`, oldest `updatedAt` first, at most
// MAX_DONE_WHEN_CHECK_BATCH per read. `3ngram-hook commitments check` makes one
// such read per run. A run passes the previous page's `nextCursor`, so with
// more than one page of commitments the rest are read on the following runs
// instead of the same oldest page being read every time.
//
// Ids, statuses, the stored reference and a time only: no topic or content.
import { z } from 'zod'
import { MAX_DONE_WHEN_LENGTH } from './done-when.js'
import { isoDateTime } from './iso-datetime.js'

/** The most commitments one check read returns. */
export const MAX_DONE_WHEN_CHECK_BATCH = 25

/**
 * The read's query. `cursor` is the commitment id a previous page returned as
 * `nextCursor`; the read continues after that commitment. A cursor that names
 * no open commitment of the caller's (resolved since, or never theirs) starts
 * again from the oldest, so it reveals nothing about other accounts. Strict,
 * so a misspelled key is a 400 rather than a silent first page; `limit` is
 * coerced because query values are strings.
 */
export const doneWhenCheckQuerySchema = z
  .object({
    cursor: z.uuid().optional(),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(MAX_DONE_WHEN_CHECK_BATCH)
      .default(MAX_DONE_WHEN_CHECK_BATCH),
  })
  .strict()
export type DoneWhenCheckQuery = z.infer<typeof doneWhenCheckQuerySchema>

/** One commitment to check: its row and memory ids, status and stored reference. */
export const doneWhenCheckItemSchema = z
  .object({
    id: z.uuid(),
    memoryId: z.uuid(),
    status: z.enum(['open', 'waiting']),
    doneWhen: z.string().min(1).max(MAX_DONE_WHEN_LENGTH),
    updatedAt: isoDateTime(),
  })
  .strict()
export type DoneWhenCheckItem = z.infer<typeof doneWhenCheckItemSchema>

/**
 * A page. `nextCursor` is the last item's id when more follow, and null on the
 * last page, after which the next read starts from the oldest again.
 */
export const doneWhenCheckResponseSchema = z
  .object({
    commitments: z.array(doneWhenCheckItemSchema).max(MAX_DONE_WHEN_CHECK_BATCH),
    hasMore: z.boolean(),
    nextCursor: z.uuid().nullable(),
  })
  .strict()
  .refine((page) => (page.nextCursor !== null) === page.hasMore, {
    message: 'nextCursor is set exactly when hasMore is true',
    path: ['nextCursor'],
  })
  .refine((page) => page.nextCursor === null || page.nextCursor === page.commitments.at(-1)?.id, {
    message: 'nextCursor is the last commitment on the page',
    path: ['nextCursor'],
  })
export type DoneWhenCheckResponse = z.infer<typeof doneWhenCheckResponseSchema>
