// SPDX-License-Identifier: Apache-2.0
// Outside-filter pointer (issue #768): when a memory just outside the caller's
// type/project filter clearly beats the best filtered hit, name it. It never
// changes the filtered hits, their ranking or their paging.
import { type SearchHit as DbSearchHit, type SearchFilters, searchFused } from '@3ngram/db'
import type { resolveDashboardPageOptions } from './search-options.js'
import { type SearchHit, shapeSearchHit } from './search-results.js'

/**
 * How far an outside match must beat the filtered top. Chosen on one replay of
 * real searches (issue #768), not yet validated on unseen ones.
 */
export const OUTSIDE_FILTER_MARGIN = 0.05

/** Outside-the-filter candidates to inspect, matching the replay's window. */
const OUTSIDE_FILTER_CANDIDATES = 5

type TenantTx = Parameters<typeof searchFused>[0]
type RankingOptions = Pick<
  ReturnType<typeof resolveDashboardPageOptions>,
  'filters' | 'weights' | 'supersessionPenalty'
>

/**
 * Drop ONLY the type and project axes. Scope separates areas such as work and
 * personal, so it is never relaxed, whether explicit or policy-applied; status
 * and the time axes stay too. Undefined when there is nothing to relax.
 */
export function relaxTypeAndProject(filters: SearchFilters): SearchFilters | undefined {
  const { memoryType, memoryTypes, project, ...rest } = filters
  if (memoryType === undefined && memoryTypes === undefined && project === undefined) {
    return undefined
  }
  // A closed row without a revision edge (an import) is not flagged superseded,
  // so "current" needs open validity too. Time travel and archived reads ask
  // for history, where closed rows are legitimate.
  const live = rest.asOf === undefined && rest.status !== 'archived'
  return live ? { ...rest, openValidityOnly: true } : rest
}

/** True when `hit` already satisfies the caller's type and project filters. */
function insideFilter(hit: DbSearchHit, filters: SearchFilters): boolean {
  if (filters.memoryType !== undefined && hit.memoryType !== filters.memoryType) return false
  if (filters.memoryTypes?.every((type) => type !== hit.memoryType)) return false
  return filters.project === undefined || hit.project === filters.project
}

/**
 * Pick the first current candidate outside the filter that clears the margin.
 *
 * KNOWN LIMIT: the FTS leg is min-max normalised within each query's own
 * candidates, so the two scores are not on exactly one scale (at most the FTS
 * weight apart). The margin was measured with this same comparison (issue
 * #768); changing one means measuring the other again.
 */
export function pickOutsideFilterHit(
  candidates: DbSearchHit[],
  filters: SearchFilters,
  filteredTop: number,
): DbSearchHit | undefined {
  const bar = filteredTop + OUTSIDE_FILTER_MARGIN
  return candidates.find((hit) => !hit.superseded && !insideFilter(hit, filters) && hit.score > bar)
}

/**
 * Rank without the type/project filters, reusing the query embedding already
 * paid for. With no filtered hit, or only superseded ones, there is nothing to beat, so no
 * pointer: otherwise almost any memory would clear the margin.
 */
export async function findOutsideFilterHit(
  tx: TenantTx,
  userId: string,
  query: string,
  queryEmbedding: number[],
  resolved: RankingOptions,
  filteredTop: DbSearchHit | undefined,
): Promise<SearchHit | undefined> {
  const relaxed = relaxTypeAndProject(resolved.filters)
  if (relaxed === undefined || filteredTop === undefined || filteredTop.superseded) return undefined
  const candidates = await searchFused(
    tx,
    userId,
    query,
    OUTSIDE_FILTER_CANDIDATES,
    resolved.weights,
    resolved.supersessionPenalty,
    queryEmbedding,
    relaxed,
  )
  const hit = pickOutsideFilterHit(candidates, resolved.filters, filteredTop.score)
  return hit === undefined ? undefined : shapeSearchHit(hit)
}
