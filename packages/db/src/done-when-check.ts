// SPDX-License-Identifier: Apache-2.0
// The commitments a local evidence check reads (issue #662, criterion 8).
//
// Open and waiting commitments with a `doneWhen`, riding a live memory, oldest
// `updated_at` first (then id), one bounded page per call. Paging is keyset:
// `after` is a commitment id from the previous page, and the page continues
// after that row's (updated_at, id) at full database precision. An `after` that
// names no open, checkable commitment of this tenant's starts from the oldest
// again, so a cursor reveals nothing about another account's rows.
//
// SQL only (hard rule 5); the caller runs it inside withTenant (hard rule 3),
// and every predicate binds user_id as well. No topic or content is read.
import { and, asc, eq, isNotNull, isNull, or, type SQL, sql } from 'drizzle-orm'
import type { TenantTx } from './client.js'
import { commitments, memories } from './schema/memory.js'

export interface DoneWhenCheckRow {
  id: string
  memoryId: string
  status: 'open' | 'waiting'
  doneWhen: string
  updatedAt: Date
}

export interface DoneWhenCheckPage {
  items: DoneWhenCheckRow[]
  hasMore: boolean
}

/** Open or waiting, with a doneWhen, on a live memory of this tenant. */
function checkable(userId: string): SQL {
  return and(
    eq(commitments.userId, userId),
    or(eq(commitments.status, 'open'), eq(commitments.status, 'waiting')),
    isNotNull(commitments.doneWhen),
    isNull(memories.validTo),
    eq(memories.status, 'active'),
  ) as SQL
}

export async function commitmentsToCheck(
  tx: TenantTx,
  userId: string,
  after: string | undefined,
  limit: number,
): Promise<DoneWhenCheckPage> {
  const conditions: SQL[] = [checkable(userId)]
  if (after !== undefined) {
    // The cursor row, read under the same predicate. When it is not there the
    // subquery is empty, NOT EXISTS holds, and the page starts from the oldest.
    const cursor = sql`(
      SELECT c.updated_at, c.id FROM commitments c
      JOIN memories m ON m.user_id = c.user_id AND m.id = c.memory_id
      WHERE c.id = ${after}::uuid AND c.user_id = ${userId}::uuid
        AND c.status IN ('open', 'waiting') AND c.done_when IS NOT NULL
        AND m.valid_to IS NULL AND m.status = 'active'
    )`
    conditions.push(
      sql`(NOT EXISTS ${cursor} OR (${commitments.updatedAt}, ${commitments.id}) > (SELECT updated_at, id FROM ${cursor} AS cur))`,
    )
  }
  const rows = await tx
    .select({
      id: commitments.id,
      memoryId: commitments.memoryId,
      status: commitments.status,
      doneWhen: commitments.doneWhen,
      updatedAt: commitments.updatedAt,
    })
    .from(commitments)
    .innerJoin(
      memories,
      and(eq(commitments.userId, memories.userId), eq(commitments.memoryId, memories.id)),
    )
    .where(and(...conditions))
    .orderBy(asc(commitments.updatedAt), asc(commitments.id))
    .limit(limit + 1)
  const items = rows.slice(0, limit).map((row) => ({
    id: row.id,
    memoryId: row.memoryId,
    // The predicate admits only these two statuses and a non-null doneWhen.
    status: row.status as DoneWhenCheckRow['status'],
    doneWhen: row.doneWhen as string,
    updatedAt: row.updatedAt,
  }))
  return { items, hasMore: rows.length > limit }
}
