// SPDX-License-Identifier: Apache-2.0
// The commitments a local evidence check reads (issue #662, criterion 8): the
// caller's open and waiting commitments with a `doneWhen`, oldest `updatedAt`
// first, one bounded page per read. The db helper holds the SQL and the
// keyset rule; this module runs it inside withTenant() (hard rule 3) and
// shapes the page. It logs nothing.
import { commitmentsToCheck, withTenant } from '@3ngram/db'
import type { DoneWhenCheckQuery, DoneWhenCheckResponse } from '@3ngram/schema'

export async function listCommitmentsToCheck(
  userId: string,
  query: DoneWhenCheckQuery,
): Promise<DoneWhenCheckResponse> {
  // The schema has checked the cursor's shape: a six-digit UTC time and a uuid.
  const [at, id] = query.cursor?.split('_') ?? []
  const after = at !== undefined && id !== undefined ? { at, id } : undefined
  const page = await withTenant(userId, (tx) => commitmentsToCheck(tx, userId, after, query.limit))
  const items = page.items.map((row) => ({
    id: row.id,
    memoryId: row.memoryId,
    status: row.status,
    doneWhen: row.doneWhen,
    updatedAt: row.updatedAt.toISOString(),
  }))
  const last = page.items.at(-1)
  return {
    commitments: items,
    hasMore: page.hasMore,
    nextCursor: last !== undefined && page.hasMore ? `${last.position}_${last.id}` : null,
  }
}
