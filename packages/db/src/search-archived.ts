// SPDX-License-Identifier: Apache-2.0
// Archived-match count (issue #607): how many ARCHIVED rows a ranked query
// would reach by its full-text match, so a caller knows to repeat the search
// with `status: 'archived'`. It returns no row and no content.
import { ARCHIVED_MATCH_CAP, type ArchivedMatches } from '@3ngram/schema'
import { sql } from 'drizzle-orm'
import type { TenantTx } from './client.js'
import { FTS_MATCH, ftsQueryCte, rowEligibility, type SearchFilters } from './search.js'

/**
 * The match is full-text only: the vector leg has no threshold here, so it
 * would "match" every embedded row. Same eligibility as the search itself with
 * status pinned to `archived`; bounded at cap + 1 rows, never a full count.
 */
export async function countArchivedMatches(
  tx: TenantTx,
  userId: string,
  query: string,
  filters: SearchFilters,
): Promise<ArchivedMatches> {
  const eligibility = rowEligibility('m.', userId, { ...filters, status: 'archived' })
  const result = await tx.execute(sql`
    WITH ${ftsQueryCte(query)}
    SELECT count(*)::int AS n FROM (
      SELECT 1 FROM memories m, q
      WHERE ${eligibility} AND ${FTS_MATCH}
      LIMIT ${ARCHIVED_MATCH_CAP + 1}
    ) bounded
  `)
  const found = Number((result.rows[0] as { n: number }).n)
  return { count: Math.min(found, ARCHIVED_MATCH_CAP), capped: found > ARCHIVED_MATCH_CAP }
}
