// SPDX-License-Identifier: Apache-2.0
// Thin REST search transports. Authentication is mounted by restRouter before
// this child router; policy resolution and search behavior remain in core.
import {
  type AccessGate,
  applyPolicyToScopeFilter,
  type BudgetEnforcement,
  type DashboardSearchPage,
  resolveRetrievalPolicy,
  type ScopedSearchResult,
  search,
  searchDashboardPage,
} from '@3ngram/core'
import type { Gateway } from '@3ngram/llm'
import {
  type DashboardSearchQuery,
  dashboardSearchQuerySchema,
  type SearchQueryInput,
  type SearchQueryV2Input,
  searchQueryV2Schema,
} from '@3ngram/schema'
import { type Request, type Response, Router } from 'express'
import { decodeSearchCursor, encodeCursor, searchFingerprint } from '../cursor.js'
import { defined, guard, tenant, toAsOf } from './route-helpers.js'

export interface SearchRouterOptions {
  gateway: Gateway | undefined
  budget?: BudgetEnforcement | undefined
  access?: AccessGate | undefined
}

function searchFilters(input: SearchQueryInput | DashboardSearchQuery) {
  return defined({
    memoryType: input.memoryType,
    scope: input.scope,
    project: input.project,
    status: input.status,
    asOf: toAsOf(input.asOf),
  })
}

function publicFilters(input: SearchQueryV2Input) {
  return {
    ...searchFilters(input),
    ...defined({
      memoryTypes: input.memoryTypes,
      recordedAfter: toDate(input.recordedAfter),
      recordedBefore: toDate(input.recordedBefore),
    }),
  }
}

function toDate(value: string | undefined): Date | undefined {
  return value === undefined ? undefined : new Date(value)
}

function publicResponse(result: ScopedSearchResult) {
  return {
    hits: result.hits.map((hit) => ({
      id: hit.id,
      memoryType: hit.memoryType,
      topic: hit.topic,
      content: hit.content,
      contentLength: hit.contentLength,
      truncated: hit.truncated,
      score: hit.score,
      superseded: hit.superseded,
      scope: hit.scope,
      project: hit.project,
      ...(hit.commitmentStatus === undefined ? {} : { commitmentStatus: hit.commitmentStatus }),
    })),
    count: result.hits.length,
    ...(result.appliedScope === null ? {} : { appliedScope: result.appliedScope }),
    ...(result.archivedMatches && { archivedMatches: result.archivedMatches }),
  }
}

async function handlePublicSearch(
  req: Request,
  res: Response,
  options: SearchRouterOptions,
): Promise<void> {
  if (options.gateway === undefined) {
    res.status(503).json({ error: 'embedding_unavailable' })
    return
  }
  // The V2 successor (ADR-0011) adds memoryTypes and the recorded_at range.
  // It stays strict, so `order`/`cursor` are 400s: list mode is MCP-only.
  const input = searchQueryV2Schema.parse(req.body)
  const userId = tenant(req)
  if (options.access) await options.access.assertRead(userId)
  const retrievalPolicy = await resolveRetrievalPolicy(userId)
  const result = await search(
    userId,
    input.query,
    { gateway: options.gateway },
    {
      limit: input.limit,
      filters: publicFilters(input),
      budget: options.budget,
      retrievalPolicy,
      archivedMatchCount: true,
    },
  )
  res.status(200).json(publicResponse(result))
}

function frozenPage(input: DashboardSearchQuery, fingerprint: string) {
  if (input.cursor === undefined) return undefined
  const decoded = decodeSearchCursor(input.cursor, fingerprint)
  // REST dashboard search only ever mints/consumes the v2 frozen-ordering
  // cursor — the v3 chronological keyset cursor (list mode) is MCP-only, and
  // this route never folds `order` into `fingerprint` above, so ANY v3 token
  // is already rejected as a typed mismatch by decodeSearchCursor before this
  // line ever runs: `fp` is REQUIRED on cursorPayloadV3Schema (v3 has no
  // legacy fp-less analogue — it is introduced alongside this same required
  // field, unlike v2's fp, which is optional only for tokens minted before it
  // existed). So this shape guard is UNREACHABLE for a well-formed v3 token;
  // it stays as defense in depth against a malformed/hand-crafted payload —
  // restart at page 1, the same graceful-restart behavior a legacy/garbled
  // cursor already gets, rather than reading `.ids`/`.scores` off the wrong
  // shape.
  if (decoded === undefined || decoded.v !== 2) return undefined
  return {
    ids: decoded.ids,
    scores: decoded.scores,
    off: decoded.off,
    ...(decoded.policyScope === undefined ? {} : { policyScope: decoded.policyScope }),
  }
}

function nextCursor(page: DashboardSearchPage, fingerprint: string): string | undefined {
  if (!page.hasMore) return undefined
  return encodeCursor({
    v: 2,
    ids: page.frozen.ids,
    scores: page.frozen.scores,
    off: page.nextOffset,
    fp: fingerprint,
    policyScope: page.frozen.policyScope,
  })
}

function dashboardResponse(page: DashboardSearchPage, cursor: string | undefined) {
  return {
    hits: page.hits.map((hit) => ({
      id: hit.id,
      memoryType: hit.memoryType,
      topic: hit.topic,
      score: hit.score,
      superseded: hit.superseded,
      ...(hit.commitmentStatus == null ? {} : { commitmentStatus: hit.commitmentStatus }),
    })),
    count: page.hits.length,
    hasMore: page.hasMore,
    ...(cursor === undefined ? {} : { nextCursor: cursor }),
    ...(page.appliedScope == null ? {} : { appliedScope: page.appliedScope }),
  }
}

async function handleDashboardSearch(
  req: Request,
  res: Response,
  options: SearchRouterOptions,
): Promise<void> {
  if (options.gateway === undefined) {
    res.status(503).json({ error: 'embedding_unavailable' })
    return
  }
  const input = dashboardSearchQuerySchema.parse(req.body)
  const filters = searchFilters(input)
  const userId = tenant(req)
  if (options.access) await options.access.assertRead(userId)
  const retrievalPolicy = await resolveRetrievalPolicy(userId)
  const policyScope = applyPolicyToScopeFilter(retrievalPolicy, filters.scope)
  const fingerprint = searchFingerprint(
    input.query,
    filters,
    policyScope.scope,
    policyScope.appliedScope !== null,
  )
  const page = await searchDashboardPage(
    userId,
    input.query,
    { gateway: options.gateway },
    defined({
      limit: input.limit,
      filters,
      frozen: frozenPage(input, fingerprint),
      budget: options.budget,
      retrievalPolicy,
    }),
  )
  res.status(200).json(dashboardResponse(page, nextCursor(page, fingerprint)))
}

export function searchRouter(options: SearchRouterOptions): Router {
  const router = Router()
  router.post('/api/v1/search', (req, res) => {
    void guard('search', res, () => handlePublicSearch(req, res, options))
  })
  router.post('/api/v1/dashboard/search', (req, res) => {
    void guard('dashboard.search', res, () => handleDashboardSearch(req, res, options))
  })
  return router
}
