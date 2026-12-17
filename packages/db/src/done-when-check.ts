// SPDX-License-Identifier: Apache-2.0
// The commitments a local evidence check reads (issue #662, criterion 8).
//
// Open and waiting commitments with a `doneWhen`, riding a live memory, oldest
// `updated_at` first (then id), one bounded page per call. Paging is keyset on
// (updated_at, id): `after` is a position, the previous page's last
// `updated_at` at full database precision and its id, and the page continues
// strictly after it. It is compared as given and never looked up, so a row that
// changed since cannot move the walk, and a position only orders this tenant's
// own rows.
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
  /** `updated_at` in UTC with six fraction digits: the keyset position. */
  position: string
}

/** A keyset position: `updated_at` with six fraction digits, and the id. */
export interface DoneWhenCheckPosition {
  at: string
  id: string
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
  after: DoneWhenCheckPosition | undefined,
  limit: number,
): Promise<DoneWhenCheckPage> {
  const conditions: SQL[] = [checkable(userId)]
  if (after !== undefined) {
    conditions.push(
      sql`(${commitments.updatedAt}, ${commitments.id}) > (${after.at}::timestamptz, ${after.id}::uuid)`,
    )
  }
  const rows = await tx
    .select({
      id: commitments.id,
      memoryId: commitments.memoryId,
      status: commitments.status,
      doneWhen: commitments.doneWhen,
      updatedAt: commitments.updatedAt,
      position: sql<string>`to_char(${commitments.updatedAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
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
    position: row.position,
  }))
  return { items, hasMore: rows.length > limit }
}
