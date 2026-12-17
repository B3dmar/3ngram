// SPDX-License-Identifier: Apache-2.0
// REST /api/v1 mirror of the core memory tools (docs/concepts/architecture.mdx
// "one core, N transports"). A THIN adapter (transports hold zero
// business logic): each route validates at the ONE boundary (the SAME
// packages/schema Zod types the MCP tools consume — NO REST-only schemas),
// calls packages/core (which runs withTenant internally:
// a route can only ever touch the authenticated key owner's rows), and shapes
// the JSON mirror of the MCP tool IO.
//
// AUTH: mounted BEHIND the EXISTING apiKeyAuth middleware (X-API-Key) — NOT
// the Bearer/OAuth mount that gates /mcp. apiKeyAuth binds req.userId; a valid
// key is FULL-ACCESS (rest/scope.ts: the api_keys table has no scope column, so
// per-route OAuth scope is N/A for v1 keys). The router applies apiKeyAuth to
// every /api/v1 path itself, so it is mountable independent of the MCP mount.
//
// ERRORS: typed core errors map to HTTP status via rest/errors.ts (the MCP
// reason_code TAXONOMY mapped to HTTP, not the MCP isError function). An unknown
// error is a generic 500 (crash-safe, no content leaked).
//
// PARITY: this ships a SMOKE-level parity guarantee (REST remember -> the
// same content found via core search); FULL REST≡MCP≡core parity comes later.
import { log } from '@3ngram/config'
import {
  type AccessGate,
  applyProposal,
  archiveMemory,
  type BudgetEnforcement,
  briefing,
  deleteAccount,
  describeEnvironment,
  type ExportEnricher,
  exportUserData,
  getAgentSessionRun,
  getBudgetStatus,
  getCurrentUser,
  getFacts,
  getMemoryById,
  getMemoryHistory,
  getSessionTriageAttempts,
  type LimitsResolver,
  listEdgeProposalsPage,
  listMemories,
  listMemoryFacets,
  listScopes,
  listSessionEvents,
  rejectProposal,
  remember,
  resolveByMemoryId,
  resolveRetrievalPolicy,
  revise,
  reviseDisposition,
} from '@3ngram/core'
import type { Gateway } from '@3ngram/llm'
import {
  accountDeleteBodySchema,
  archiveMemoryBodySchema,
  briefingToolInputV3Schema,
  factsQueryInputV2Schema,
  memoriesListQuerySchema,
  proposalRejectBodySchema,
  proposalsListQuerySchema,
  proposalsListResponseSchema,
  rememberToolInputV2Schema,
  resolveToolInputSchema,
  reviseToolRequestSchema,
  sessionEventsQuerySchema,
  sessionRunIdSchema,
} from '@3ngram/schema'
import { Router } from 'express'
import { z } from 'zod'
import { decodeProposalsCursor, encodeProposalsCursor, proposalsFingerprint } from '../cursor.js'
import { apiOrSessionAuth } from '../middleware/api-or-session.js'
import type { RateLimiterMiddleware } from '../middleware/rate-limit.js'
import { parseOutput } from '../output-validation.js'
import { SERVER_VERSION } from '../version.js'
import { doneWhenRouter } from './done-when-router.js'
import { evidenceRouter } from './evidence-router.js'
import { defined, guard, mergeReviseTarget, tenant, toAsOf, toRange } from './route-helpers.js'
import { searchRouter } from './search-router.js'
import { sessionRouter } from './session-router.js'
import { settingsRouter } from './settings-router.js'

// A non-UUID :id path segment can never match a stored uuid column, so treat a
// malformed id the same as an unknown id (404) instead of letting Postgres raise
// a uuid cast error that guard()'s catch surfaces as a generic 500 (mirrors the
// apiKeyIdSchema boundary in routes/api-keys.ts).
const pathIdSchema = z.uuid()

/** Options the boot wiring injects: the embedding gateway (undefined when not configured). */
export interface RestRouterOptions {
  /** Embedding gateway threaded through createApp (same seam mcpRouter gets) — undefined when env-gated off. */
  gateway: Gateway | undefined
  /** Per-API-key rate limiter for /api/v1. Mounted BEFORE apiOrSessionAuth. Session Bearer requests (no X-API-Key) skip it. */
  rateLimiter?: RateLimiterMiddleware
  /** Budget enforcement — gates every metered embed on /api/v1.
   * Threaded into remember/revise/import (pre-persist) and search (query embed).
   * Undefined → no budget gate (test/back-compat). */
  budget?: BudgetEnforcement | undefined
  /** Access gate — asserts read/write access on every /api/v1 route.
   * Undefined → no access guard (test/back-compat). */
  access?: AccessGate | undefined
  /** Billing-neutral resource-limit resolver. Omitted fields are unlimited. */
  limits?: LimitsResolver | undefined
  /** Account-deletion cleanup hook. The private repo injects platform-specific
   * cleanup; undefined → self-host runs no extra work. Apache code never imports
   * the private repo. */
  onAccountDeletion?: ((userId: string) => Promise<void>) | undefined
  /** GDPR-export enricher. The private repo adds extra user-owned rows to the
   * archive; undefined → self-host omits them. */
  exportEnricher?: ExportEnricher | undefined
}

function historyIdentity(memory: {
  id: string
  memoryType: string
  topic: string
  project: string | null
  scope: string
  status: string
  validFrom: Date
  validTo: Date | null
  recordedAt: Date
  createdAt: Date
  isCurrent: boolean
  lifecycleState: string
}) {
  return {
    id: memory.id,
    memoryType: memory.memoryType,
    topic: memory.topic,
    project: memory.project ?? null,
    scope: memory.scope,
    status: memory.status,
    validFrom: memory.validFrom.toISOString(),
    validTo: memory.validTo?.toISOString() ?? null,
    recordedAt: memory.recordedAt.toISOString(),
    createdAt: memory.createdAt.toISOString(),
    isCurrent: memory.isCurrent,
    lifecycleState: memory.lifecycleState,
  }
}

function historyEdge(edge: {
  id: string
  fromId: string
  toId: string
  edgeType: string
  createdBy: string
  createdAt: Date
}) {
  return {
    id: edge.id,
    fromId: edge.fromId,
    toId: edge.toId,
    edgeType: edge.edgeType,
    createdBy: edge.createdBy,
    createdAt: edge.createdAt.toISOString(),
  }
}

function historyRelationship(relationship: {
  memory: Parameters<typeof historyIdentity>[0]
  edge: Parameters<typeof historyEdge>[0]
}) {
  return {
    memory: historyIdentity(relationship.memory),
    edge: historyEdge(relationship.edge),
  }
}

/**
 * Build the /api/v1 REST router. Every route is guarded by apiOrSessionAuth
 * (applied at the router level), so the whole mirror is reachable with EITHER a
 * valid X-API-Key (C3) OR a session Bearer token (C2, from POST /auth/login) —
 * both bind req.userId identically. The mount stays independent of the MCP Bearer
 * (OAuth) mount.
 */
export function restRouter(options: RestRouterOptions): Router {
  const router = Router()
  // Per-key rate-limiter: mounted BEFORE apiOrSessionAuth so the bucket
  // is the cheapest first gate. Requests without req.apiKeyId (session Bearer)
  // skip it transparently (undefined key -> pass through).
  if (options.rateLimiter !== undefined) {
    router.use('/api/v1', options.rateLimiter)
  }
  // Combined auth on EVERY /api/v1 path: X-API-Key OR session
  // Bearer. Mounted here (not in app.ts) so the router is self-contained and
  // mountable independent of the MCP Bearer mount.
  router.use('/api/v1', apiOrSessionAuth)
  router.use(searchRouter(options))
  // Hook-facing session lifecycle (open/close/heartbeat + the debrief render)
  // and the Stop-nudge handshake (triage/begin + triage/complete). Its own
  // module for the same reason search has one: these routes share a concern
  // with each other, not with the memory mirror.
  router.use(sessionRouter(options))
  // Tenant settings (the judgment opt-in, issue #225).
  router.use(settingsRouter())
  // The evidence staging route a local doneWhen checker calls (issue #662).
  router.use(evidenceRouter(options))
  // The local evidence check's read (issue #662, criterion 8).
  router.use(doneWhenRouter(options))

  // POST /api/v1/memories — remember (mirrors the MCP remember tool). Core
  // remember() is THE validation boundary; we re-parse here only to echo the
  // normalized write (null project) in the response, exactly as the MCP tool
  // does. The echoed scope is the one core WROTE (write-scope policy, #235).
  // Embedding is ack-before-embed: never awaited.
  router.post('/api/v1/memories', (req, res) => {
    void guard('memories', res, async () => {
      const input = rememberToolInputV2Schema.parse(req.body)
      // Budget is wired alongside the gateway: it gates the embed this write will
      // kick, so it applies only when there is an embed to incur cost. The access
      // gate is threaded independently (even on the embeddings-off path) so the
      // write access guard runs on every write (no bypass).
      const gatewayOpts =
        options.gateway === undefined
          ? { access: options.access, limits: options.limits }
          : {
              gateway: options.gateway,
              budget: options.budget,
              access: options.access,
              limits: options.limits,
            }
      const written = await remember(tenant(req), input, 'user_api', gatewayOpts)
      void written.embed.settled.catch(() => false)
      const embedded = options.gateway === undefined ? 'off' : 'pending'
      res.status(201).json(
        defined({
          memory: {
            id: written.id,
            memoryType: input.memoryType,
            topic: input.topic,
            scope: written.scope,
            project: input.project ?? null,
          },
          embedded,
          commitmentId: written.commitmentId,
          // Present only when facts were written, so a body without `facts`
          // returns the byte-identical shipped response (defined() drops
          // undefined keys). Ids only — the triples are memory content.
          factIds: written.factIds,
        }),
      )
    })
  })

  // GET /api/v1/memories — bounded LIVE-memory list for the dashboard.
  // Query params (limit/offset/type/scope/project/status, plus the V2 filters
  // memoryTypes/recordedAfter/recordedBefore — issue #48) arrive as
  // strings over a GET; the numeric ones are coerced BEFORE the single parse
  // against memoriesListQuerySchema. Core listMemories runs the
  // page + its unpaged total in one withTenant tx; the route shapes the
  // identity-only envelope (NO content).
  // `project` may appear once (string) or repeated (?project=a&project=b → string[])
  // — the schema accepts both; the db layer uses eq/inArray accordingly.
  router.get('/api/v1/memories', (req, res) => {
    void guard('memories.list', res, async () => {
      const query = memoriesListQuerySchema.parse(
        defined({
          limit: req.query.limit === undefined ? undefined : Number(req.query.limit),
          offset: req.query.offset === undefined ? undefined : Number(req.query.offset),
          type: req.query.type,
          scope: req.query.scope,
          project: req.query.project,
          status: req.query.status,
          // Filters V2 (issue #48): memoryTypes repeats like project (string
          // once, string[] repeated); the range bounds arrive as ISO strings.
          memoryTypes: req.query.memoryTypes,
          recordedAfter: req.query.recordedAfter,
          recordedBefore: req.query.recordedBefore,
        }),
      )
      // ACCESS GUARD: read access is asserted BEFORE the db op runs (self-host
      // allowAllAccess allows all; back-compat null-guard when no gate is wired).
      if (options.access) await options.access.assertRead(tenant(req))
      // The schema names the filter `type`; the core/db query names it
      // `memoryType` (the column). Bridge here so the wire stays dashboard-facing.
      // limit/offset carry schema defaults (always present); the OPTIONAL filters
      // are stripped of undefined keys so the exactOptional db query type fits.
      const page = await listMemories(tenant(req), {
        limit: query.limit,
        offset: query.offset,
        ...defined({
          memoryType: query.type,
          memoryTypes: query.memoryTypes,
          scope: query.scope,
          project: query.project,
          status: query.status,
          // ISO -> Date at the transport boundary (the same coercion the MCP
          // search tool applies to its recorded_at range bounds).
          recordedAfter:
            query.recordedAfter === undefined ? undefined : new Date(query.recordedAfter),
          recordedBefore:
            query.recordedBefore === undefined ? undefined : new Date(query.recordedBefore),
        }),
      })
      res.status(200).json({
        memories: page.memories.map((memory) => ({
          id: memory.id,
          memoryType: memory.memoryType,
          topic: memory.topic,
          project: memory.project ?? null,
          scope: memory.scope,
          status: memory.status,
          ...(memory.commitmentStatus === undefined || memory.commitmentStatus === null
            ? {}
            : { commitmentStatus: memory.commitmentStatus }),
          recordedAt: memory.recordedAt.toISOString(),
          createdAt: memory.createdAt.toISOString(),
        })),
        count: page.memories.length,
        total: page.total,
      })
    })
  })

  // GET /api/v1/memories/facets — DISTINCT scope + project values from the
  // tenant's LIVE memories. Registered BEFORE /:id so Express
  // does not match "facets" as an :id param. Returns {scopes, projects} arrays
  // ordered ASC. Content discipline: only user-defined labels.
  router.get('/api/v1/memories/facets', (req, res) => {
    void guard('memories.facets', res, async () => {
      // ACCESS GUARD: facets expose the tenant's scope/project labels
      // (memory-derived), so read access is asserted BEFORE the read (self-host
      // allowAllAccess allows all).
      if (options.access) await options.access.assertRead(tenant(req))
      const facets = await listMemoryFacets(tenant(req))
      res.status(200).json({ scopes: facets.scopes, projects: facets.projects })
    })
  })

  // GET /api/v1/agent-sessions/:sessionRunId/events — typed provenance read
  // (docs/concepts/session-continuity.mdx layer 3). A NARROWING of the
  // history rule, not an exception: exactly one payload key (`sessionRunId`)
  // is projected; the history DTO stays metadata-only. Core asserts the run is
  // tenant-owned, so an unknown/foreign id raises UnknownSessionRunError ->
  // 400 invalid_input — the same status the write path gives the same mistake.
  // The path id is parsed with the SAME uuid boundary so a malformed id gets
  // that status too rather than the 404 :id routes use — and through
  // sessionRunIdSchema, which canonicalizes the spelling: the reader compares
  // payload->>'sessionRunId' as TEXT, so an uppercase id would clear the
  // uuid-typed ownership check and then match nothing (session-run-id.ts).
  //
  // req.query is passed WHOLE to the strict schema rather than hand-picked into
  // a fresh { cursor, limit } object: rebuilding the object would discard a
  // misspelled key such as `?cursro=` before `.strict()` could reject it, and
  // the caller would silently get page 1 again instead of a 400. The schema
  // coerces `limit` because query values are strings (or an array on a repeated
  // param). Logs carry ids and counts only, never payload (hard rule 6).
  router.get('/api/v1/agent-sessions/:sessionRunId/events', (req, res) => {
    void guard('agent-sessions.events', res, async () => {
      const sessionRunId = sessionRunIdSchema.parse(req.params.sessionRunId)
      const query = sessionEventsQuerySchema.parse(req.query)
      // ACCESS GUARD: provenance is per-tenant audit data, so read access is
      // asserted BEFORE the read (self-host allowAllAccess allows all).
      if (options.access) await options.access.assertRead(tenant(req))
      const page = await listSessionEvents(tenant(req), sessionRunId, query)
      res.status(200).json({
        items: page.items.map((event) => ({
          id: event.id,
          memoryId: event.memoryId,
          eventKind: event.eventKind,
          actorKind: event.actorKind,
          sessionRunId: event.sessionRunId,
          createdAt: event.createdAt.toISOString(),
        })),
        ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
        truncated: page.truncated,
      })
    })
  })

  // GET /api/v1/agent-sessions/:sessionRunId — the bookkeeping-row read
  // (issue #203). The #166 validation phase scores closer commitment recall by
  // comparing `briefedMemories` (what the run was shown) against what its
  // events resolved; the agent-sessions surface was POST-only, so that metric
  // was not computable over REST. Read-only: being measured must never refresh
  // a lease or resurrect a closed row. Same id boundary and error shape as the
  // events route — an unknown/foreign id raises UnknownSessionRunError -> 400
  // invalid_input, and the path id parses through sessionRunIdSchema so an
  // uppercase spelling is canonicalized rather than matching nothing.
  // `last_message_excerpt` and the watermark ids are deliberately not
  // projected (the excerpt is content with exactly one consumer, the closer;
  // the run's events are the events endpoint's job). `briefedMemories` is the
  // CURRENT activation's snapshot — a reopening startup restamps it — so a
  // recall reader over a reopened run scopes events by `briefingDeliveredAt`
  // (agentSessionRunResponseSchema documents the contract).
  router.get('/api/v1/agent-sessions/:sessionRunId', (req, res) => {
    void guard('agent-sessions.get', res, async () => {
      const sessionRunId = sessionRunIdSchema.parse(req.params.sessionRunId)
      // ACCESS GUARD: the row carries tenant data (briefed topics, facets), so
      // read access is asserted BEFORE the read (self-host allows all).
      if (options.access) await options.access.assertRead(tenant(req))
      const run = await getAgentSessionRun(tenant(req), sessionRunId)
      res.status(200).json({
        sessionRunId: run.id,
        agent: run.agent,
        sessionId: run.sessionId,
        source: run.source,
        project: run.project,
        scope: run.scope,
        selector: run.selector,
        activationEpoch: run.activationEpoch,
        triageStatus: run.triageStatus,
        openedAt: run.openedAt.toISOString(),
        closedAt: run.closedAt?.toISOString() ?? null,
        lastSeenAt: run.lastSeenAt.toISOString(),
        briefingDeliveredAt: run.briefingDeliveredAt?.toISOString() ?? null,
        briefedMemories: run.briefedMemories,
      })
    })
  })

  // GET /api/v1/agent-sessions/:sessionRunId/triage-attempts — the run's
  // interactive nudge history (issue #203), oldest first. The other half of
  // the validation bar: nudge ignore-rate needs attempt outcomes (`expired` =
  // armed with zero writes vs `completed`), which the row's terminal status
  // alone loses once a run re-arms. The log is bounded (newest
  // MAX_TRIAGE_ATTEMPT_LOG entries); `count` is the true total ever armed and
  // `truncated` says when the two disagree. An entry with no `outcome` was
  // never finalized — in flight while the row is `pending`, abandoned
  // otherwise. Same id boundary and error shape as the routes above.
  router.get('/api/v1/agent-sessions/:sessionRunId/triage-attempts', (req, res) => {
    void guard('agent-sessions.triage-attempts', res, async () => {
      const sessionRunId = sessionRunIdSchema.parse(req.params.sessionRunId)
      // ACCESS GUARD: attempt bookkeeping is per-tenant audit data, so read
      // access is asserted BEFORE the read (self-host allows all).
      if (options.access) await options.access.assertRead(tenant(req))
      // Core owns the `truncated` derivation (hard rule 5) — this route is
      // serialization only, and the payload is already JSON-shaped.
      const attempts = await getSessionTriageAttempts(tenant(req), sessionRunId)
      res.status(200).json(attempts)
    })
  })

  // GET /api/v1/scopes — list the tenant's registered scopes.
  router.get('/api/v1/scopes', (req, res) => {
    void guard('scopes.list', res, async () => {
      // ACCESS GUARD: the scope registry is per-tenant user data, so read access
      // is asserted BEFORE the read (self-host allowAllAccess allows all); parity
      // with the MCP configure_scope list action.
      if (options.access) await options.access.assertRead(tenant(req))
      const scopes = await listScopes(tenant(req))
      res.status(200).json({
        scopes: scopes.map((s) => ({
          id: s.id,
          name: s.name,
          aliases: s.aliases,
          createdAt: s.createdAt.toISOString(),
        })),
        count: scopes.length,
      })
    })
  })

  // GET /api/v1/memories/:id/history — identity-only lineage + audit trail for
  // dashboard detail. Registered before /:id for route clarity. Returns no
  // content and no raw audit payload values: only identity fields, typed edges,
  // event kind/actor/time, payload metadata, and ALLOWLISTED payload keys as
  // sibling fields — today only `sessionRunId` (issue #262), projected and
  // re-parsed in packages/db the same way the agent-sessions events route
  // narrows it, plus `createdBySessionRunId` (the run on this memory's own
  // native `create` event). Both are ids, not content. The one content field is
  // `lastResolutionReason` (issue #234): the owner's reason for the latest
  // transition of the commitment riding this memory, returned only on this
  // authenticated, tenant-scoped read and never logged.
  router.get('/api/v1/memories/:id/history', (req, res) => {
    void guard('memories.history', res, async () => {
      const id = pathIdSchema.safeParse(req.params.id)
      if (!id.success) {
        res.status(404).json({ error: 'not_found' })
        return
      }
      // ACCESS GUARD: history exposes lineage + audit, so read access is asserted
      // BEFORE the read (self-host allowAllAccess allows all); matches the inspect
      // (getMemoryById) guard.
      if (options.access) await options.access.assertRead(tenant(req))
      const history = await getMemoryHistory(tenant(req), id.data)
      // Partial-failure degrades to 200 with `sections` flags. Emit a
      // content-free signal (id + status + error class name only)
      // when a section is unavailable so ops can see degradation without a 500.
      if (
        history.sections.lineage === 'unavailable' ||
        history.sections.events === 'unavailable' ||
        history.sections.provenance === 'unavailable'
      ) {
        log().warn(
          {
            route: 'memories.history',
            memoryId: id.data,
            sections: history.sections,
            sectionErrors: history.sectionErrors ?? {},
          },
          'rest: memory history degraded',
        )
      }
      res.status(200).json({
        memory: historyIdentity(history.memory),
        lineage: {
          nodes: history.lineage.nodes.map(historyIdentity),
          edges: history.lineage.edges.map(historyEdge),
          truncated: history.lineage.truncated,
        },
        directRelationships: {
          predecessors: history.directRelationships.predecessors.map(historyRelationship),
          successors: history.directRelationships.successors.map(historyRelationship),
          truncated: history.directRelationships.truncated,
        },
        auditEvents: history.auditEvents.map((event) => ({
          id: event.id,
          eventKind: event.eventKind,
          actorKind: event.actorKind,
          createdAt: event.createdAt.toISOString(),
          payloadMetadata: event.payloadMetadata,
          sessionRunId: event.sessionRunId,
        })),
        eventsTruncated: history.eventsTruncated,
        ...(history.provenance !== undefined ? { provenance: history.provenance } : {}),
        createdBySessionRunId: history.createdBySessionRunId,
        lastResolutionReason: history.lastResolutionReason,
        sections: history.sections,
      })
    })
  })

  // GET /api/v1/memories/:id — inspect a single memory. Core
  // getMemoryById throws MemoryNotFoundError for an absent/cross-tenant id, which
  // the mapper turns into a 404. Returns the full row INCLUDING content (inspect
  // is its JTBD) — the content is never logged.
  router.get('/api/v1/memories/:id', (req, res) => {
    void guard('memories.inspect', res, async () => {
      const id = pathIdSchema.safeParse(req.params.id)
      if (!id.success) {
        res.status(404).json({ error: 'not_found' })
        return
      }
      // ACCESS GUARD: read access is asserted BEFORE the row is read (self-host
      // allowAllAccess allows all).
      if (options.access) await options.access.assertRead(tenant(req))
      const memory = await getMemoryById(tenant(req), id.data)
      res.status(200).json({
        id: memory.id,
        memoryType: memory.memoryType,
        topic: memory.topic,
        content: memory.content,
        scope: memory.scope,
        project: memory.project ?? null,
        status: memory.status,
        ...(memory.commitmentStatus === undefined || memory.commitmentStatus === null
          ? {}
          : { commitmentStatus: memory.commitmentStatus, doneWhen: memory.doneWhen ?? null }),
        tags: memory.tags,
        validFrom: memory.validFrom.toISOString(),
        validTo: memory.validTo?.toISOString() ?? null,
        recordedAt: memory.recordedAt.toISOString(),
        createdAt: memory.createdAt.toISOString(),
      })
    })
  })

  // GET /api/v1/facts — get_facts (mirrors the MCP get_facts tool). Filters arrive
  // as query params; factsQueryInputV2Schema is the boundary. The MCP tool takes
  // the bi-temporal `asOf` coordinate and the range-read `range` window in the body;
  // over a GET querystring we accept BOTH as flat keys — `validAt`/`asKnownAt`
  // for asOf, `from`/`to` for range — and reshape them into their nested objects
  // BEFORE the single parse. The SAME factsQueryInputV2Schema validates it, so
  // asOfSchema's/factsRangeSchema's empty-object refines and the range/asOf
  // mutual-exclusion + inverted-range superRefine still reject as a 400 (no
  // silent drop). Each of `asOf`/`range` is omitted entirely when neither of its
  // keys is present (current-facts default). ISO strings are coerced to Date at
  // the core boundary via toAsOf/toRange, exactly as the MCP get_facts handler
  // bridges (apps/server/src/mcp/tools.ts).
  router.get('/api/v1/facts', (req, res) => {
    void guard('facts', res, async () => {
      const asOf =
        req.query.validAt === undefined && req.query.asKnownAt === undefined
          ? undefined
          : defined({ validAt: req.query.validAt, asKnownAt: req.query.asKnownAt })
      const range =
        req.query.from === undefined && req.query.to === undefined
          ? undefined
          : defined({ from: req.query.from, to: req.query.to })
      const input = factsQueryInputV2Schema.parse(
        defined({
          subject: req.query.subject,
          predicate: req.query.predicate,
          asOf,
          range,
          limit: req.query.limit === undefined ? undefined : Number(req.query.limit),
        }),
      )
      // ACCESS GUARD: read access is asserted BEFORE facts are read (self-host
      // allowAllAccess allows all).
      if (options.access) await options.access.assertRead(tenant(req))
      const facts = await getFacts(
        tenant(req),
        defined({
          subject: input.subject,
          predicate: input.predicate,
          asOf: toAsOf(input.asOf),
          range: toRange(input.range),
          limit: input.limit,
        }),
      )
      res.status(200).json({
        facts: facts.map((fact) => ({
          id: fact.id,
          subject: fact.subject,
          predicate: fact.predicate,
          value: fact.value,
          confidence: fact.confidence,
          validFrom: fact.validFrom.toISOString(),
          validTo: fact.validTo?.toISOString() ?? null,
          recordedAt: fact.recordedAt.toISOString(),
        })),
        count: facts.length,
      })
    })
  })

  // GET /api/v1/briefing — mirrors the MCP briefing tool. Flat query params
  // (kind/scope/project/includeUnscoped/mode) are reshaped into the nested
  // selector BEFORE the single briefingToolInputV3Schema parse. Bounds V2
  // (issue #45): `sections` arrives comma-separated
  // (`?sections=commitments,overdue` — a querystring has no natural array;
  // repeated `?sections=` params also work via the qs array) and
  // `sectionLimit` as an integer string — both reshaped BEFORE the SAME single
  // parse, so the schema still 400s duplicates/unknown names and out-of-range
  // limits (no second validation layer). Selector V2 (issue #46):
  // `kind=scope_project` takes scope AND project together; `includeUnscoped`
  // arrives as the literal string true/false — only those two coerce to a
  // boolean, anything else rides through for the schema's 400 (the same
  // Number(...) idiom the numeric params use). A legacy query parses
  // byte-identically through V3 (pinned in packages/schema). `now` is stamped
  // here.
  router.get('/api/v1/briefing', (req, res) => {
    void guard('briefing', res, async () => {
      const includeUnscoped =
        req.query.includeUnscoped === 'true'
          ? true
          : req.query.includeUnscoped === 'false'
            ? false
            : req.query.includeUnscoped
      const input = briefingToolInputV3Schema.parse(
        defined({
          selector: defined({
            kind: req.query.kind,
            scope: req.query.scope,
            project: req.query.project,
            includeUnscoped,
          }),
          mode: req.query.mode,
          sections:
            typeof req.query.sections === 'string'
              ? req.query.sections.split(',')
              : req.query.sections,
          sectionLimit:
            req.query.sectionLimit === undefined ? undefined : Number(req.query.sectionLimit),
        }),
      )
      // ACCESS GUARD: the briefing is memory-derived, so read access is asserted
      // BEFORE the read (self-host allowAllAccess allows all); parity with the MCP
      // briefing tool.
      if (options.access) await options.access.assertRead(tenant(req))
      // RETRIEVAL-SCOPE POLICY (issue #47): REST parity — the same injected
      // policy as the MCP briefing tool; core narrows a kind:'all' selector
      // under 'default' (result carries appliedScope) or rejects it under
      // 'require' (typed 400 with the registered scopes in `detail`).
      const retrievalPolicy = await resolveRetrievalPolicy(tenant(req))
      // Optional knobs ride only when present (exactOptionalPropertyTypes),
      // exactly as the MCP briefing handler bridges (mcp/tools-orient.ts).
      const result = await briefing(tenant(req), {
        selector: input.selector,
        mode: input.mode,
        now: new Date(),
        ...(input.sections !== undefined ? { sections: input.sections } : {}),
        ...(input.sectionLimit !== undefined ? { sectionLimit: input.sectionLimit } : {}),
        retrievalPolicy,
      })
      res.status(200).json(result)
    })
  })

  // POST /api/v1/memories/:id/revise — revise (mirrors the MCP revise tool). The
  // body is the full successor write, a `kind: "move"` refile (issue #233), or
  // a `kind: "archive"` disposition (issue #217); core is THE validation
  // boundary.
  // :id is the target — merged into the body BEFORE the single parse, so the URL
  // and body cannot disagree (the URL wins): as predecessorId for a successor or
  // move, as the one-element memoryIds batch for a disposition.
  router.post('/api/v1/memories/:id/revise', (req, res) => {
    void guard('revise', res, async () => {
      const input = reviseToolRequestSchema.parse(mergeReviseTarget(req.body, req.params.id))
      // Only a disposition carries `memoryIds` (same dispatch as the MCP tool).
      if ('memoryIds' in input) {
        const result = await reviseDisposition(tenant(req), input, 'user_api', {
          access: options.access,
        })
        res.status(200).json(result)
        return
      }
      const gatewayOpts =
        options.gateway === undefined
          ? { access: options.access, limits: options.limits }
          : {
              gateway: options.gateway,
              budget: options.budget,
              access: options.access,
              limits: options.limits,
            }
      const written = await revise(tenant(req), input, 'user_api', gatewayOpts)
      void written.embed.settled.catch(() => false)
      // A move appends no row, so there is nothing to embed: `off`, not `pending`.
      const isMove = 'kind' in input && input.kind === 'move'
      const embedded = isMove || options.gateway === undefined ? 'off' : 'pending'
      res.status(200).json({
        memory: {
          id: written.id,
          memoryType: written.memoryType,
          topic: written.topic,
          // Inherited from the predecessor when omitted (issue #222); the
          // moved row's own filing for a move (issue #233).
          scope: written.scope,
          project: written.project,
        },
        embedded,
      })
    })
  })

  // POST /api/v1/memories/:id/resolve — resolve (mirrors the MCP resolve tool,
  // keyed on the MEMORY id from D1). :id -> memoryId merged with body -> status,
  // THEN validated against resolveToolInputSchema (single boundary). Serves
  // resolve AND unresolve (resolved -> open) — the FSM owns legality. The
  // optional `reason` (issue #234) passes straight through to core.
  router.post('/api/v1/memories/:id/resolve', (req, res) => {
    void guard('resolve', res, async () => {
      const merged = { ...(req.body as Record<string, unknown>), memoryId: req.params.id }
      const input = resolveToolInputSchema.parse(merged)
      // ACCESS GUARD: write access is asserted BEFORE the db op runs (self-host
      // allowAllAccess allows all).
      if (options.access) await options.access.assertWrite(tenant(req))
      const result = await resolveByMemoryId(
        tenant(req),
        input.memoryId,
        input.status,
        'user_api',
        input.sessionRunId,
        input.reason,
      )
      res.status(200).json({ commitmentId: result.id, status: result.status })
    })
  })

  // POST /api/v1/memories/:id/archive — archive an active memory of ANY type
  // (the unguarded operator form; the agent-facing form is the revise archive
  // disposition, issue #217, which rejects blockers and live commitments). status flips
  // 'active' -> 'archived'; valid_to stays NULL, so the row lands in the archived
  // bucket GET /memories?status=archived and GET /stats read. Optional body
  // carries sessionRunId; omitted body is the same as {}. A malformed uuid path
  // is the same 404 as an unknown id. Core throws MemoryNotFoundError for an
  // absent, cross-tenant, already-archived, or superseded id — the mapper's 404.
  router.post('/api/v1/memories/:id/archive', (req, res) => {
    void guard('archive', res, async () => {
      const id = pathIdSchema.safeParse(req.params.id)
      if (!id.success) {
        res.status(404).json({ error: 'not_found' })
        return
      }
      const body = archiveMemoryBodySchema.parse(req.body ?? {})
      // ACCESS GUARD: write access is asserted BEFORE the db op runs (self-host
      // allowAllAccess allows all).
      if (options.access) await options.access.assertWrite(tenant(req))
      const archived = await archiveMemory(tenant(req), id.data, 'user_api', body.sessionRunId)
      res.status(200).json({ id: archived.id, status: archived.status })
    })
  })

  // GET /api/v1/proposals — bounded, cursor-paginated EDGE-proposal list
  // (issue #320). status/limit/cursor arrive as query params; limit is coerced
  // before the single parse against proposalsListQuerySchema. The cursor is
  // bound to the REST edge-only walk, the status filter and the tenant (hashed),
  // so an MCP cursor, a cursor for another status, or another tenant's cursor is
  // a 400. The route shapes the records (timestamps to ISO; rationale may be
  // null) and validates the envelope against proposalsListResponseSchema
  // (a shape fault is a 500 invalid_output, never a silently wrong page).
  router.get('/api/v1/proposals', (req, res) => {
    void guard('proposals.list', res, async () => {
      const query = proposalsListQuerySchema.parse(
        defined({
          status: req.query.status,
          limit: req.query.limit === undefined ? undefined : Number(req.query.limit),
          cursor: req.query.cursor,
        }),
      )
      // ACCESS GUARD: proposals are memory-derived (consolidation candidates over
      // the tenant's memories), so read access is asserted BEFORE the read
      // (self-host allowAllAccess allows all).
      if (options.access) await options.access.assertRead(tenant(req))
      const fp = proposalsFingerprint({
        surface: 'rest',
        kinds: ['edge'],
        status: query.status,
        tenant: tenant(req),
      })
      const after = query.cursor === undefined ? undefined : decodeProposalsCursor(query.cursor, fp)
      const page = await listEdgeProposalsPage(tenant(req), {
        status: query.status,
        limit: query.limit,
        after,
      })
      const body = parseOutput('proposals.list', proposalsListResponseSchema, {
        proposals: page.proposals.map((proposal) => ({
          id: proposal.id,
          fromId: proposal.fromId,
          toId: proposal.toId,
          edgeType: proposal.edgeType,
          memoryType: proposal.memoryType,
          similarity: proposal.similarity,
          rationale: proposal.rationale,
          status: proposal.status,
          decidedAt: proposal.decidedAt?.toISOString() ?? null,
          createdAt: proposal.createdAt.toISOString(),
        })),
        // `count` keeps its shipped meaning: rows on THIS page, never a total.
        count: page.proposals.length,
        totals: page.totals,
        hasMore: page.hasMore,
        ...(page.next === undefined ? {} : { nextCursor: encodeProposalsCursor(page.next, fp) }),
      })
      res.status(200).json(body)
    })
  })

  // POST /api/v1/proposals/:id/apply — accept a proposal over the
  // EXISTING core applyProposal. A dashboard apply is attributed to the user_api
  // actor (the human reviewer acting through the UI). A missing/decided proposal
  // -> ProposalNotFoundError -> 404; a stale-successor apply -> 409 (the mapper).
  router.post('/api/v1/proposals/:id/apply', (req, res) => {
    void guard('proposals.apply', res, async () => {
      const id = pathIdSchema.safeParse(req.params.id)
      if (!id.success) {
        res.status(404).json({ error: 'not_found' })
        return
      }
      // ACCESS GUARD: applying a proposal mutates the graph — write access is
      // asserted BEFORE the db op (self-host allowAllAccess allows all).
      if (options.access) await options.access.assertWrite(tenant(req))
      const applied = await applyProposal(tenant(req), id.data, 'user_api')
      res.status(200).json({ id: applied.id, status: applied.status })
    })
  })

  // POST /api/v1/proposals/:id/reject — reject a proposal. The
  // optional {rationale} body is validated but not yet stored —
  // interim contract until a reviewer-rationale column lands.
  router.post('/api/v1/proposals/:id/reject', (req, res) => {
    void guard('proposals.reject', res, async () => {
      const id = pathIdSchema.safeParse(req.params.id)
      if (!id.success) {
        res.status(404).json({ error: 'not_found' })
        return
      }
      // Parse (and thereby validate) the optional body even though core does not
      // consume the rationale yet — a malformed body is a 400 at the boundary,
      // never a silent accept.
      proposalRejectBodySchema.parse(req.body ?? {})
      // ACCESS GUARD: rejecting a proposal mutates its state — write access is
      // asserted BEFORE the db op (self-host allowAllAccess allows all).
      if (options.access) await options.access.assertWrite(tenant(req))
      const rejected = await rejectProposal(tenant(req), id.data)
      res.status(200).json({ id: rejected.id, status: rejected.status })
    })
  })

  // GET /api/v1/stats — the bounded environment COUNT aggregates via
  // the EXISTING core describeEnvironment (which wraps getEnvironmentStats). Only
  // the stats half is surfaced — counts only, NEVER content/values.
  router.get('/api/v1/stats', (req, res) => {
    void guard('stats', res, async () => {
      // ACCESS GUARD: stats are per-tenant memory-derived counts, so read access
      // is asserted BEFORE the read (self-host allowAllAccess allows all); parity
      // with MCP describe_environment.
      if (options.access) await options.access.assertRead(tenant(req))
      const report = await describeEnvironment(tenant(req))
      res.status(200).json(report.stats)
    })
  })

  // GET /api/v1/me — the authenticated identity. Works under BOTH
  // auth paths (X-API-Key and session Bearer both bind req.userId). Returns
  // {id,email}; the email is never logged.
  // DELIBERATELY UNGATED: returns ACCOUNT identity (id + email), not memory
  // or memory-derived data. A denied user must still reach their own account to
  // manage it — gating identity would lock them out of self-service. Not a
  // tenant-memory surface, so no gate applies.
  router.get('/api/v1/me', (req, res) => {
    void guard('me', res, async () => {
      const user = await getCurrentUser(tenant(req))
      res.status(200).json({ id: user.id, email: user.email })
    })
  })

  // GET /api/v1/version — the running server build, for deploy verification.
  // Answers "is the new build actually serving yet?", which nothing else could:
  // /health and /ready report liveness/readiness but carry no build identity, so
  // a post-deploy probe cannot tell a finished rollout from one still in flight
  // and may verify the PREVIOUS build while reporting success.
  //
  // AUTHENTICATED, on purpose: this sits behind apiOrSessionAuth like every
  // /api/v1 route, so the exact version is never disclosed on an unauthenticated
  // surface. That matches how /ready refuses to leak catalog/role detail in its
  // HTTP response. Deploy tooling authenticates anyway.
  //
  // DELIBERATELY UNGATED: returns the server's own build identity — not memory,
  // not memory-derived, not tenant data — so no access gate applies. Keeping it
  // ungated also keeps it orthogonal to the AccessGate: a deploy probe must stay
  // answerable when the gate itself is broken, which is precisely the situation
  // an operator most needs to identify the running build.
  router.get('/api/v1/version', (_req, res) => {
    void guard('version', res, async () => {
      res.status(200).json({ version: SERVER_VERSION })
    })
  })

  // GET /api/v1/budget — the caller's current budget status (effective cap +
  // consumed this cycle). Read-only. NOTE: the operator WRITE
  // (PUT cap_usd_override) is intentionally NOT exposed here: effectiveCap =
  // override ?? tierCap, so a self-service override would let a user nullify
  // their own cost cap. The override is operator-managed (admin-write only;
  // app_user has no UPDATE on plan_tiers and the override write awaits a distinct
  // admin-auth surface). 503 when budget enforcement is not wired (mirrors the
  // search embedding-unavailable contract).
  // DELIBERATELY UNGATED: returns cost status (cap + consumption), not memory or
  // memory-derived data. A denied user must keep reading their own budget status —
  // it is the very surface that explains a denial; gating it would be
  // self-defeating.
  router.get('/api/v1/budget', (req, res) => {
    void guard('budget', res, async () => {
      if (options.budget === undefined) {
        res.status(503).json({ error: 'budget_unavailable' })
        return
      }
      const status = await getBudgetStatus(options.budget, tenant(req))
      res.status(200).json({
        effectiveCapUsd: status.effectiveCapUsd,
        consumedUsd: status.consumedUsd,
        capUsdOverride: status.capUsdOverride,
        periodStart: status.periodStart?.toISOString() ?? null,
        periodEnd: status.periodEnd?.toISOString() ?? null,
      })
    })
  })

  // GET /api/v1/export — GDPR Art. 20 data portability. A
  // self-serve, machine-readable download of the caller's COMPLETE dataset:
  // account identity (never the password hash) + every memory/fact/commitment/
  // scope/edge/memory-event/proposal they own (the full set of tenant PII,
  // plus the typed memory graph), across all lifecycle states
  // (docs/concepts/memory-model.mdx retains superseded rows —
  // the export includes them). Core exportUserData runs withTenant at REPEATABLE
  // READ, so the whole archive is one consistent snapshot and a route can only ever
  // return the authenticated owner's rows; the content it returns is
  // the JTBD and is NEVER logged.
  // ACCESS GUARD: the export is a memory-derived read, so read access is asserted
  // BEFORE the read (self-host allowAllAccess allows all), matching every other
  // read route's idiom.
  // Content-Disposition makes it a browser download with a dated filename.
  router.get('/api/v1/export', (req, res) => {
    void guard('export', res, async () => {
      if (options.access) await options.access.assertRead(tenant(req))
      const data = await exportUserData(tenant(req), options.exportEnricher)
      const stamp = new Date().toISOString().slice(0, 10)
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.setHeader('Content-Disposition', `attachment; filename="3ngram-export-${stamp}.json"`)
      res.status(200).json({
        format: '3ngram.account-export.v1',
        exportedAt: new Date().toISOString(),
        account: {
          id: data.account.id,
          email: data.account.email,
          emailVerifiedAt: data.account.emailVerifiedAt?.toISOString() ?? null,
          createdAt: data.account.createdAt.toISOString(),
          updatedAt: data.account.updatedAt.toISOString(),
        },
        memories: data.memories.map((memory) => ({
          id: memory.id,
          memoryType: memory.memoryType,
          topic: memory.topic,
          content: memory.content,
          scope: memory.scope,
          project: memory.project ?? null,
          status: memory.status,
          tags: memory.tags,
          validFrom: memory.validFrom.toISOString(),
          validTo: memory.validTo?.toISOString() ?? null,
          recordedAt: memory.recordedAt.toISOString(),
          createdAt: memory.createdAt.toISOString(),
          updatedAt: memory.updatedAt.toISOString(),
          lastReviewedAt: memory.lastReviewedAt?.toISOString() ?? null,
        })),
        facts: data.facts.map((fact) => ({
          id: fact.id,
          sourceFactProposalId: fact.sourceFactProposalId,
          memoryId: fact.memoryId,
          subject: fact.subject,
          predicate: fact.predicate,
          value: fact.value,
          confidence: fact.confidence,
          validFrom: fact.validFrom.toISOString(),
          validTo: fact.validTo?.toISOString() ?? null,
          recordedAt: fact.recordedAt.toISOString(),
          createdAt: fact.createdAt.toISOString(),
        })),
        commitments: data.commitments.map((commitment) => ({
          id: commitment.id,
          memoryId: commitment.memoryId,
          status: commitment.status,
          owner: commitment.owner ?? null,
          dueAt: commitment.dueAt?.toISOString() ?? null,
          recurrence: commitment.recurrence ?? null,
          nextSurfacingAt: commitment.nextSurfacingAt?.toISOString() ?? null,
          resolvedAt: commitment.resolvedAt?.toISOString() ?? null,
          lastResolutionReason: commitment.lastResolutionReason ?? null,
          doneWhen: commitment.doneWhen ?? null,
          createdAt: commitment.createdAt.toISOString(),
          updatedAt: commitment.updatedAt.toISOString(),
        })),
        scopes: data.scopes.map((scope) => ({
          id: scope.id,
          name: scope.name,
          aliases: scope.aliases,
          createdAt: scope.createdAt.toISOString(),
        })),
        edges: data.edges.map((edge) => ({
          id: edge.id,
          sourceConsolidationProposalId: edge.sourceConsolidationProposalId,
          sourceRetentionProposalId: edge.sourceRetentionProposalId,
          fromId: edge.fromId,
          toId: edge.toId,
          edgeType: edge.edgeType,
          createdBy: edge.createdBy,
          createdAt: edge.createdAt.toISOString(),
        })),
        memoryEvents: data.memoryEvents.map((event) => ({
          id: event.id,
          memoryId: event.memoryId,
          eventKind: event.eventKind,
          actorKind: event.actorKind,
          payload: event.payload ?? null,
          createdAt: event.createdAt.toISOString(),
        })),
        proposals: data.proposals.map((proposal) => ({
          id: proposal.id,
          fromId: proposal.fromId,
          toId: proposal.toId,
          edgeType: proposal.edgeType,
          memoryType: proposal.memoryType,
          similarity: proposal.similarity,
          rationale: proposal.rationale ?? null,
          status: proposal.status,
          decidedAt: proposal.decidedAt?.toISOString() ?? null,
          createdAt: proposal.createdAt.toISOString(),
        })),
        factProposals: data.factProposals.map((proposal) => ({
          id: proposal.id,
          memoryId: proposal.memoryId,
          subject: proposal.subject,
          predicate: proposal.predicate,
          value: proposal.value,
          confidence: proposal.confidence,
          validFrom: proposal.validFrom?.toISOString() ?? null,
          validTo: proposal.validTo?.toISOString() ?? null,
          memoryType: proposal.memoryType,
          rationale: proposal.rationale ?? null,
          status: proposal.status,
          decidedAt: proposal.decidedAt?.toISOString() ?? null,
          createdAt: proposal.createdAt.toISOString(),
        })),
        resolutionProposals: data.resolutionProposals.map((proposal) => ({
          id: proposal.id,
          memoryId: proposal.memoryId,
          source: proposal.source,
          sessionRunId: proposal.sessionRunId,
          probability: proposal.probability,
          evidenceReference: proposal.evidenceReference,
          evidenceState: proposal.evidenceState,
          evidenceObservedAt: proposal.evidenceObservedAt?.toISOString() ?? null,
          status: proposal.status,
          decidedAt: proposal.decidedAt?.toISOString() ?? null,
          createdAt: proposal.createdAt.toISOString(),
        })),
        retentionProposals: data.retentionProposals.map((proposal) => ({
          id: proposal.id,
          memoryId: proposal.memoryId,
          action: proposal.action,
          relatedMemoryId: proposal.relatedMemoryId,
          probability: proposal.probability,
          probabilities: proposal.probabilities,
          model: proposal.model,
          status: proposal.status,
          decidedAt: proposal.decidedAt?.toISOString() ?? null,
          createdAt: proposal.createdAt.toISOString(),
        })),
        agentSessions: data.agentSessions.map((session) => ({
          id: session.id,
          agent: session.agent,
          sessionId: session.sessionId,
          source: session.source,
          project: session.project ?? null,
          scope: session.scope ?? null,
          selector: session.selector,
          openedAt: session.openedAt.toISOString(),
          closedAt: session.closedAt?.toISOString() ?? null,
          lastSeenAt: session.lastSeenAt.toISOString(),
          activationEpoch: session.activationEpoch,
          triageStatus: session.triageStatus,
          triageAttemptId: session.triageAttemptId ?? null,
          triageArmedAt: session.triageArmedAt?.toISOString() ?? null,
          triageAttemptLog: session.triageAttemptLog,
          triageAttemptCount: session.triageAttemptCount,
          lastTriagedEventIds: session.lastTriagedEventIds,
          briefingDeliveredAt: session.briefingDeliveredAt?.toISOString() ?? null,
          briefedMemories: session.briefedMemories,
          lastMessageExcerpt: session.lastMessageExcerpt ?? null,
          needsLook: session.needsLook,
          closerFailureCount: session.closerFailureCount,
          closerNextAttemptAt: session.closerNextAttemptAt?.toISOString() ?? null,
        })),
        userBudgets: data.userBudgets.map((budget) => ({
          id: budget.id,
          capUsdOverride: budget.capUsdOverride ?? null,
          periodStart: budget.periodStart?.toISOString() ?? null,
          periodEnd: budget.periodEnd?.toISOString() ?? null,
          updatedAt: budget.updatedAt.toISOString(),
        })),
        llmUsage: data.llmUsage.map((usage) => ({
          id: usage.id,
          operation: usage.operation,
          model: usage.model,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          costUsd: usage.costUsd ?? null,
          createdAt: usage.createdAt.toISOString(),
        })),
        profile: data.profile
          ? {
              role: data.profile.role,
              useCase: data.profile.useCase,
              aiTools: data.profile.aiTools,
              referralSource: data.profile.referralSource,
              createdAt: data.profile.createdAt.toISOString(),
              updatedAt: data.profile.updatedAt.toISOString(),
            }
          : null,
        retrievalPolicy: data.retrievalPolicy
          ? {
              mode: data.retrievalPolicy.mode,
              defaultScope: data.retrievalPolicy.defaultScope,
              updatedAt: data.retrievalPolicy.updatedAt.toISOString(),
            }
          : null,
        writeScopePolicy: data.writeScopePolicy
          ? {
              mode: data.writeScopePolicy.mode,
              defaultScope: data.writeScopePolicy.defaultScope,
              updatedAt: data.writeScopePolicy.updatedAt.toISOString(),
            }
          : null,
        judgmentPolicy: data.judgmentPolicy
          ? {
              mode: data.judgmentPolicy.mode,
              updatedAt: data.judgmentPolicy.updatedAt.toISOString(),
            }
          : null,
        accountGrants: data.accountGrants.map((grant) => ({
          accountUserId: grant.accountUserId,
          label: grant.label,
        })),
        // Rows a deployment's ExportEnricher added, under their own key so they
        // cannot collide with engine fields. Omitted when no hook is injected.
        ...(data.extensions === undefined ? {} : { extensions: data.extensions }),
        counts: {
          memories: data.memories.length,
          facts: data.facts.length,
          commitments: data.commitments.length,
          scopes: data.scopes.length,
          edges: data.edges.length,
          memoryEvents: data.memoryEvents.length,
          proposals: data.proposals.length,
          factProposals: data.factProposals.length,
          resolutionProposals: data.resolutionProposals.length,
          retentionProposals: data.retentionProposals.length,
          agentSessions: data.agentSessions.length,
          userBudgets: data.userBudgets.length,
          llmUsage: data.llmUsage.length,
        },
      })
    })
  })

  // DELETE /api/v1/account — self-serve account deletion (GDPR Art. 17).
  // Requires an explicit { confirm: true } body (validated at the
  // ONE schema boundary). Core deleteAccount erases the caller's PII in place and
  // physically deletes NO memory-domain row (docs/concepts/memory-model.mdx; the runtime
  // grant forbids it), revokes every credential, runs the optional platform
  // cleanup hook (absent on self-host — no private import), and writes a
  // content-free audit tombstone. Idempotent.
  // DELIBERATELY UNGATED (mirrors /me, /budget): a denied user MUST be able to
  // exercise their erasure right — gating deletion behind access status would trap
  // them. Response carries counts only.
  router.delete('/api/v1/account', (req, res) => {
    void guard('account.delete', res, async () => {
      accountDeleteBodySchema.parse(req.body ?? {})
      const result = await deleteAccount(tenant(req), {
        now: new Date(),
        ...(options.onAccountDeletion !== undefined
          ? { onAccountDeletion: options.onAccountDeletion }
          : {}),
      })
      res.status(200).json({
        deleted: true,
        alreadyDeleted: result.alreadyDeleted,
        erased: {
          memories: result.erased.memories,
          facts: result.erased.facts,
          commitments: result.erased.commitments,
          proposals: result.erased.proposals,
          factProposals: result.erased.factProposals,
          agentSessions: result.erased.agentSessions,
          sessionsDeleted: result.erased.sessionsDeleted,
          apiKeysRevoked: result.erased.apiKeysRevoked,
          oauthTokensRevoked: result.erased.oauthTokensRevoked,
          oauthCodesDeleted: result.erased.oauthCodesDeleted,
          passwordResetTokensDeleted: result.erased.passwordResetTokensDeleted,
          emailVerificationTokensDeleted: result.erased.emailVerificationTokensDeleted,
        },
      })
    })
  })

  return router
}
