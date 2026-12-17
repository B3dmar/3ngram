// SPDX-License-Identifier: Apache-2.0
// The commitments a local evidence check reads (issue #662, criterion 8).
//
// `GET /api/v1/commitments/done-when` lists the caller's open and waiting
// commitments that have a `doneWhen`, oldest `updatedAt` first, at most
// MAX_DONE_WHEN_CHECK_BATCH per read. `3ngram-hook commitments check` makes one
// such read per run. A run passes the previous page's `nextCursor`, so with
// more than one page of commitments the rest are read on the following runs
// instead of the same oldest page being read every time. The cursor is a
// position (time and id), not a row reference, so a commitment that changes
// between runs cannot move the walk past rows it has not read yet.
//
// Ids, statuses, the stored reference and a time only: no topic or content.
import { z } from 'zod'
import { MAX_DONE_WHEN_LENGTH } from './done-when.js'
import { isoDateTime } from './iso-datetime.js'

/** The most commitments one check read returns. */
export const MAX_DONE_WHEN_CHECK_BATCH = 25

/**
 * A page position: the last commitment's `updated_at` at full database
 * precision (six fraction digits) and its id, joined by `_`. It names a
 * position, never a row, so it is read the same whatever happened to that
 * commitment since, and it can only ever position a read within the caller's
 * own commitments.
 */
export const doneWhenCheckCursorSchema = z
  .string()
  .max(64)
  .refine(
    (cursor) => {
      const [at, id, ...rest] = cursor.split('_')
      return (
        rest.length === 0 &&
        z.iso.datetime({ precision: 6 }).safeParse(at).success &&
        z.uuid().safeParse(id).success
      )
    },
    { message: 'cursor is <updatedAt with six fraction digits>_<commitment id>' },
  )

/**
 * The read's query. `cursor` is a previous page's `nextCursor`; the read
 * continues after that position. Strict, so a misspelled key is a 400 rather
 * than a silent first page; `limit` is coerced because query values are
 * strings.
 */
export const doneWhenCheckQuerySchema = z
  .object({
    cursor: doneWhenCheckCursorSchema.optional(),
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
 * A page. `nextCursor` is the last item's position when more follow, and null
 * on the last page, after which the next read starts from the oldest again.
 */
export const doneWhenCheckResponseSchema = z
  .object({
    commitments: z.array(doneWhenCheckItemSchema).max(MAX_DONE_WHEN_CHECK_BATCH),
    hasMore: z.boolean(),
    nextCursor: doneWhenCheckCursorSchema.nullable(),
  })
  .strict()
  .refine((page) => (page.nextCursor !== null) === page.hasMore, {
    message: 'nextCursor is set exactly when hasMore is true',
    path: ['nextCursor'],
  })
  .refine(
    (page) =>
      page.nextCursor === null || page.nextCursor.endsWith(`_${page.commitments.at(-1)?.id}`),
    { message: 'nextCursor is the last commitment on the page', path: ['nextCursor'] },
  )
export type DoneWhenCheckResponse = z.infer<typeof doneWhenCheckResponseSchema>
