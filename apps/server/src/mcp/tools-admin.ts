// SPDX-License-Identifier: Apache-2.0
// MCP ADMIN tools: configure_scope, describe_environment,
// review_proposals — the D3 slice of the registered surface. THIN
// adapters: each validates at the ONE schema boundary
// (packages/schema), calls the COMPLETE core service, shapes the structured
// result, and holds zero business logic.
//
// TWO-LAYER SCOPE MODEL (orchestrator decision). The registry-level
// requiredScope is the PRE-handler floor (runTool checks it before the handler
// runs). configure_scope and review_proposals span BOTH a read action (list) and
// write actions, so they declare an `anyOf: [memory:read, memory:write]` floor:
// runTool admits a token carrying EITHER scope. read is NOT a superset of write,
// so a single memory:read floor would wrongly lock a WRITE-ONLY token out of its
// mutations before the handler could run — anyOf fixes that while staying
// fail-closed (an empty token-scope set satisfies no floor). The HANDLER then
// asserts the action-specific scope from ctx.scopes: list needs memory:read,
// every MUTATING action (create/rename/set_aliases/delete; reject/accept) needs
// memory:write, returning the SAME insufficient_scope error shape runTool uses.
// The split is exercised at BOTH layers in the contract tests.
//
// REDACTION: describe_environment carries capabilities (tool
// NAMES + count + version), the scope registry, and bounded COUNTS only — never
// an env value, DSN, key, or base URL. The output schema has no field for one and
// no handler here reads process.env or a secret.
//
// REGISTRATION SCHEMAS: SDK v2 accepts Standard Schema objects directly, so the
// action-discriminated unions are registered without a permissive raw-shape
// bridge. The exact per-action contract is enforced at the transport boundary.
import { log, mcpToolErrors } from '@3ngram/config'
import {
  acceptProposalAnyKind,
  createScope,
  type DecidedProposal,
  deleteScope,
  describeEnvironment,
  type FactProposalRecord,
  listProposalsPage,
  listScopes,
  type ProposalRecord,
  type ResolutionProposalRecord,
  type RetentionProposalRecord,
  rejectProposalAnyKind,
  renameScope,
  type ScopeRecord,
  setRetrievalDefault,
  setScopeAliases,
  setWriteDefault,
} from '@3ngram/core'
import { MEMORY_READ_SCOPE, MEMORY_WRITE_SCOPE, type MemoryScope } from '@3ngram/core/auth'
import {
  type ConfigureScopeInputV3,
  configureScopeInputV3Schema,
  configureScopeOutputV3Schema,
  describeEnvironmentInputSchema,
  describeEnvironmentOutputV5Schema,
  type ReviewProposalsInput,
  reviewProposalsInputSchema,
  reviewProposalsOutputV5Schema,
} from '@3ngram/schema'
import type { CallToolResult } from '@modelcontextprotocol/server'
import { decodeProposalsCursor, encodeProposalsCursor, proposalsFingerprint } from '../cursor.js'
import { parseOutput } from '../output-validation.js'
import { SERVER_VERSION } from '../version.js'
import { READ_ONLY_ANNOTATIONS } from './tool-annotations.js'
import type { ToolContext, ToolDefinition } from './tools.js'

type ToolResult = CallToolResult

/**
 * Wrap a structured payload as a tool success result (text mirror + structured).
 * The mirror is deliberate and load-bearing: see the `ok` doc comment in
 * tools.ts for why it cannot be dropped and what the >2x duplication costs
 * (issue #75).
 */
function ok(structured: Record<string, unknown>): ToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(structured) }],
    structuredContent: structured,
  }
}

/** Wrap a typed failure as an isError result. The message names the class only. */
function fail(message: string): ToolResult {
  return { content: [{ type: 'text', text: message }], isError: true }
}

/**
 * Per-action scope gate (layer 2 of the two-layer model). The registry `anyOf`
 * floor (layer 1, runTool) admits a token carrying EITHER read or write; the
 * action then needs its EXACT scope — list → memory:read, mutations →
 * memory:write. Returns an isError matching runTool's insufficient_scope shape
 * (and counts the same metric) when the token lacks the action scope; undefined
 * to proceed. Fail-closed: an empty ctx.scopes carries no scope.
 */
function requireScope(
  toolName: string,
  ctx: ToolContext,
  scope: MemoryScope,
): ToolResult | undefined {
  if (ctx.scopes.includes(scope)) return undefined
  mcpToolErrors.add(1, { tool_name: toolName, reason_code: 'insufficient_scope' })
  log().warn(
    { tool_name: toolName, required_scope: scope },
    'mcp: action rejected for insufficient scope',
  )
  return fail(`insufficient scope: ${scope} required`)
}

/** Shape a core scope record for the structured output (Date -> ISO string). */
function toScopeOutput(s: ScopeRecord) {
  return { id: s.id, name: s.name, aliases: s.aliases, createdAt: s.createdAt.toISOString() }
}

/** Shape a core proposal record for the structured output (Dates -> ISO strings). */
function toProposalOutput(p: ProposalRecord) {
  return {
    id: p.id,
    fromId: p.fromId,
    toId: p.toId,
    edgeType: p.edgeType,
    memoryType: p.memoryType,
    similarity: p.similarity,
    rationale: p.rationale,
    status: p.status,
    decidedAt: p.decidedAt === null ? null : p.decidedAt.toISOString(),
    createdAt: p.createdAt.toISOString(),
  }
}

/**
 * Dispatch a configure_scope ACTION to the right core call. The `anyOf` registry
 * floor admits read OR write; this handler gates the EXACT action scope (layer 2)
 * before any core call: list → memory:read, mutations → memory:write.
 */
async function runConfigureScope(
  input: ConfigureScopeInputV3,
  ctx: ToolContext,
): Promise<ToolResult> {
  if (input.action === 'list') {
    const denied = requireScope('configure_scope', ctx, MEMORY_READ_SCOPE)
    if (denied !== undefined) return denied
    // ACCESS GUARD: listing the tenant scope registry is a READ of user data — read
    // access is asserted BEFORE the db op (self-host allowAllAccess allows all).
    if (ctx.access) await ctx.access.assertRead(ctx.userId)
    const scopes = await listScopes(ctx.userId)
    return ok(
      parseOutput('configure_scope', configureScopeOutputV3Schema, {
        action: 'list',
        scopes: scopes.map(toScopeOutput),
        count: scopes.length,
      }),
    )
  }
  const denied = requireScope('configure_scope', ctx, MEMORY_WRITE_SCOPE)
  if (denied !== undefined) return denied
  // ACCESS GUARD: every mutating scope action (create/rename/set_aliases/delete/
  // set_retrieval_default/set_write_default) is a WRITE — write access is
  // asserted BEFORE the db op (self-host allowAllAccess allows all).
  if (ctx.access) await ctx.access.assertWrite(ctx.userId)

  switch (input.action) {
    case 'create': {
      const scope = await createScope(ctx.userId, input.name, input.aliases)
      return upserted(scope)
    }
    case 'rename': {
      const scope = await renameScope(ctx.userId, input.name, input.newName)
      return upserted(scope)
    }
    case 'set_aliases': {
      const scope = await setScopeAliases(ctx.userId, input.name, input.aliases)
      return upserted(scope)
    }
    case 'delete': {
      await deleteScope(ctx.userId, input.name)
      return ok(
        parseOutput('configure_scope', configureScopeOutputV3Schema, {
          action: 'deleted',
          name: input.name,
        }),
      )
    }
    case 'set_retrieval_default': {
      // Shape consistency (mode↔scope pairing) was enforced by the schema
      // boundary; core asserts the SEMANTIC invariant (a default scope must be
      // REGISTERED -> typed ScopeNotFoundError, mapped by errors.ts) and
      // returns the stored setting, echoed as the policy record.
      const policy = await setRetrievalDefault(ctx.userId, {
        mode: input.mode,
        scope: input.scope,
      })
      return ok(
        parseOutput('configure_scope', configureScopeOutputV3Schema, {
          action: 'retrieval_default_set',
          policy,
        }),
      )
    }
    case 'set_write_default': {
      // Same split as set_retrieval_default (issue #235): shape at the schema
      // boundary, registry existence in core (ScopeNotFoundError for an
      // unregistered name or an alias), stored policy echoed back.
      const policy = await setWriteDefault(ctx.userId, { mode: input.mode, scope: input.scope })
      return ok(
        parseOutput('configure_scope', configureScopeOutputV3Schema, {
          action: 'write_default_set',
          policy,
        }),
      )
    }
    default:
      // Exhaustiveness guard: every mutating action is handled above. The strict
      // union makes this unreachable; it pins the compiler to flag a NEW action.
      return input satisfies never
  }
}

function upserted(scope: ScopeRecord): ToolResult {
  return ok(
    parseOutput('configure_scope', configureScopeOutputV3Schema, {
      action: 'upserted',
      scope: toScopeOutput(scope),
    }),
  )
}

/**
 * Dispatch a review_proposals ACTION. The `anyOf` registry floor admits read OR
 * write; this handler gates the EXACT action scope (layer 2): list →
 * memory:read, reject/accept → memory:write. accept applies the proposal of
 * whichever kind the id names: an edge is materialized (and a supersedes/updates
 * edge closes the predecessor), a fact is written, a resolution resolves its
 * commitment, a retention verdict archives or supersedes the memory (a conflict
 * verdict only records the review). Edges answer `applied`; the other kinds
 * answer their own `applied_*` variant.
 */
async function runReviewProposals(
  input: ReviewProposalsInput,
  ctx: ToolContext,
): Promise<ToolResult> {
  if (input.action === 'list') {
    const denied = requireScope('review_proposals', ctx, MEMORY_READ_SCOPE)
    if (denied !== undefined) return denied
    // ACCESS GUARD: proposals are memory-derived, so listing them is a READ — read
    // access is asserted BEFORE the db op (self-host allowAllAccess allows all).
    if (ctx.access) await ctx.access.assertRead(ctx.userId)
    // The continuation is bound to this surface's kinds, the status filter and
    // the tenant (hashed): a mismatched cursor is a typed invalid-input error.
    const fp = proposalsFingerprint({
      surface: 'mcp',
      kinds: ['edge', 'fact', 'resolution', 'retention'],
      status: input.status,
      tenant: ctx.userId,
    })
    const after = input.cursor === undefined ? undefined : decodeProposalsCursor(input.cursor, fp)
    const page = await listProposalsPage(ctx.userId, {
      status: input.status,
      limit: input.limit,
      after,
    })
    const { proposals, factProposals, resolutionProposals, retentionProposals } = page
    return ok(
      parseOutput('review_proposals', reviewProposalsOutputV5Schema, {
        action: 'list',
        proposals: proposals.map(toProposalOutput),
        // `count` stays the EDGE count ON THIS PAGE: it is the shipped field,
        // never reinterpreted as a total (`totals` carries those).
        count: proposals.length,
        // Key OMITTED when there are none, so an edge-only page never grows an
        // empty array.
        ...(factProposals.length > 0
          ? { factProposals: factProposals.map(toFactProposalOutput) }
          : {}),
        ...(resolutionProposals.length > 0
          ? { resolutionProposals: resolutionProposals.map(toResolutionProposalOutput) }
          : {}),
        ...(retentionProposals.length > 0
          ? { retentionProposals: retentionProposals.map(toRetentionProposalOutput) }
          : {}),
        counts: {
          edge: proposals.length,
          fact: factProposals.length,
          resolution: resolutionProposals.length,
          retention: retentionProposals.length,
        },
        totals: page.totals,
        hasMore: page.hasMore,
        ...(page.next === undefined ? {} : { nextCursor: encodeProposalsCursor(page.next, fp) }),
      }),
    )
  }
  const denied = requireScope('review_proposals', ctx, MEMORY_WRITE_SCOPE)
  if (denied !== undefined) return denied
  // ACCESS GUARD: accept/reject materialize or close edges over the tenant's
  // memories — a WRITE. Write access is asserted BEFORE the db op (self-host
  // allowAllAccess allows all).
  if (ctx.access) await ctx.access.assertWrite(ctx.userId)

  // The id alone identifies the kind (uuidv7, disjoint across the four kinds'
  // tables), so the shipped single-id input is unchanged; core probes each
  // kind's table in turn.
  const decided =
    input.action === 'accept'
      ? await acceptProposalAnyKind(ctx.userId, input.proposalId, 'user_mcp')
      : await rejectProposalAnyKind(ctx.userId, input.proposalId)
  return ok(
    parseOutput('review_proposals', reviewProposalsOutputV5Schema, toDecisionOutput(decided)),
  )
}

/** Shape a core retention-proposal record for the structured output (Dates -> ISO). */
function toRetentionProposalOutput(p: RetentionProposalRecord) {
  return {
    id: p.id,
    memoryId: p.memoryId,
    action: p.action,
    relatedMemoryId: p.relatedMemoryId,
    probability: p.probability,
    model: p.model,
    status: p.status,
    decidedAt: p.decidedAt === null ? null : p.decidedAt.toISOString(),
    createdAt: p.createdAt.toISOString(),
  }
}

/**
 * Shape a core resolution-proposal record for the structured output (Dates ->
 * ISO), by source (issue #662): a closer record carries its run and
 * probability, an evidence record the reference checked and the state observed.
 * The columns the other source forbids are never emitted.
 */
function toResolutionProposalOutput(p: ResolutionProposalRecord) {
  const lifecycle = {
    status: p.status,
    decidedAt: p.decidedAt === null ? null : p.decidedAt.toISOString(),
    createdAt: p.createdAt.toISOString(),
  }
  if (p.source === 'evidence') {
    return {
      id: p.id,
      memoryId: p.memoryId,
      source: p.source,
      evidenceReference: p.evidenceReference,
      evidenceState: p.evidenceState,
      evidenceObservedAt: p.evidenceObservedAt?.toISOString() ?? null,
      ...lifecycle,
    }
  }
  return {
    id: p.id,
    memoryId: p.memoryId,
    source: p.source,
    sessionRunId: p.sessionRunId,
    probability: p.probability,
    ...lifecycle,
  }
}

/** Shape a core fact-proposal record for the structured output (Dates -> ISO). */
function toFactProposalOutput(p: FactProposalRecord) {
  return {
    id: p.id,
    memoryId: p.memoryId,
    subject: p.subject,
    predicate: p.predicate,
    value: p.value,
    memoryType: p.memoryType,
    confidence: p.confidence,
    validFrom: p.validFrom === null ? null : p.validFrom.toISOString(),
    validTo: p.validTo === null ? null : p.validTo.toISOString(),
    rationale: p.rationale,
    status: p.status,
    decidedAt: p.decidedAt === null ? null : p.decidedAt.toISOString(),
    createdAt: p.createdAt.toISOString(),
  }
}

/**
 * Map a decided proposal to its output variant. Each kind gets DISTINCT
 * discriminator literals so a client matching on `applied`/`rejected` keeps
 * receiving the edge payload it was written against.
 */
function toDecisionOutput(decided: DecidedProposal): Record<string, unknown> {
  switch (decided.kind) {
    case 'edge':
      return { action: 'rejected', proposal: toProposalOutput(decided.proposal) }
    case 'edge_applied':
      return { action: 'applied', proposal: toProposalOutput(decided.proposal) }
    case 'fact':
      return { action: 'rejected_fact', proposal: toFactProposalOutput(decided.proposal) }
    case 'fact_applied':
      return {
        action: 'applied_fact',
        proposal: toFactProposalOutput(decided.proposal),
        factId: decided.factId,
      }
    case 'resolution':
      return {
        action: 'rejected_resolution',
        proposal: toResolutionProposalOutput(decided.proposal),
      }
    case 'resolution_applied':
      return {
        action: 'applied_resolution',
        proposal: toResolutionProposalOutput(decided.proposal),
        commitmentId: decided.commitmentId,
        commitmentStatus: decided.commitmentStatus,
      }
    case 'retention':
      return { action: 'rejected_retention', proposal: toRetentionProposalOutput(decided.proposal) }
    case 'retention_applied':
      return { action: 'applied_retention', proposal: toRetentionProposalOutput(decided.proposal) }
  }
}

/**
 * Build the three admin tool definitions. `toolNames` is injected by the
 * registry (tools.ts) so describe_environment can report the FULL surface
 * (including itself) without a circular import — tools.ts owns TOOLS; this module
 * is imported BY it, so it cannot read the final array at module load.
 */
export function createAdminTools(toolNames: () => readonly string[]): ToolDefinition[] {
  const configureScopeTool: ToolDefinition = {
    name: 'configure_scope',
    // Layer-1 floor: anyOf read|write, so a read-only token can `list` AND a
    // write-only token can mutate. The handler gates the exact action scope.
    requiredScope: { anyOf: [MEMORY_READ_SCOPE, MEMORY_WRITE_SCOPE] },
    config: {
      title: 'Configure Scope',
      description:
        'Manage your memory scopes: list, create, rename, set aliases, or delete (registry only — existing memories keep their scope). set_retrieval_default binds your READS to a scope: mode "default" narrows unscoped search/briefing/handoff calls to the given scope (results report appliedScope), "require" rejects unscoped reads until a scope is passed, "off" restores unrestricted reads (scope must be null for require/off). Mutating actions require the write scope.',
      inputSchema: configureScopeInputV3Schema,
      outputSchema: configureScopeOutputV3Schema,
      // Per-action tool, so the hints describe the WORST action it can take —
      // that is how a client uses them (deciding whether to prompt). `delete`
      // removes a scope registry entry, hence destructiveHint: true. It does NOT
      // touch memories (they keep their scope string), so hard rule 1 still
      // holds; the hint is about the registry, not the corpus. `create`/`rename`
      // are not repeatable, so idempotentHint: false.
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async handler(args, ctx) {
      const input = configureScopeInputV3Schema.parse(args)
      return runConfigureScope(input, ctx)
    },
  }

  const describeEnvironmentTool: ToolDefinition = {
    name: 'describe_environment',
    requiredScope: MEMORY_READ_SCOPE,
    config: {
      title: 'Describe Environment',
      description:
        'Report server capabilities (tool names, count, version), your registered scopes, your active retrieval-scope policy (retrievalScopePolicy), and bounded memory/commitment counts. Exposes no secrets or configuration values.',
      inputSchema: describeEnvironmentInputSchema,
      // V4 (account identity #321, capped facets #168) + writeScopePolicy (#235).
      outputSchema: describeEnvironmentOutputV5Schema,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async handler(args, ctx) {
      describeEnvironmentInputSchema.parse(args)
      // ACCESS GUARD: the report exposes the tenant's scope registry + per-tenant
      // memory/commitment COUNTS (memory-derived), so read access is asserted BEFORE
      // the db op (self-host allowAllAccess allows all). The static capabilities half
      // is not reached on a denial — the whole tool is a tenant-data read.
      if (ctx.access) await ctx.access.assertRead(ctx.userId)
      const report = await describeEnvironment(ctx.userId)
      const names = toolNames()
      const output = parseOutput('describe_environment', describeEnvironmentOutputV5Schema, {
        // The authenticated account (issue #321): its users.id, read by core from
        // the live users row — identity, distinct from scopes and the policies.
        account: { id: report.account.id },
        capabilities: { tools: [...names], toolCount: names.length, version: SERVER_VERSION },
        scopes: report.scopes.map(toScopeOutput),
        // The live scope/project inventory (issue #168), inlined for hosts that
        // never surface the threengram://facets resource to the model. Core
        // already capped it per array and flagged what it cut.
        facets: {
          scopes: report.facets.scopes,
          projects: report.facets.projects,
          truncated: report.facets.truncated,
        },
        // The active retrieval-scope policy (issue #47): a bounded mode enum +
        // a registered scope NAME — the redaction posture is unchanged.
        retrievalScopePolicy: report.retrievalScopePolicy,
        // The effective write-scope policy (issue #235), same redaction posture.
        writeScopePolicy: report.writeScopePolicy,
        stats: {
          memoriesByType: report.stats.memoriesByType,
          activeMemories: report.stats.activeMemories,
          supersededMemories: report.stats.supersededMemories,
          archivedMemories: report.stats.archivedMemories,
          commitmentsByStatus: report.stats.commitmentsByStatus,
        },
      })
      return ok(output)
    },
  }

  const reviewProposalsTool: ToolDefinition = {
    name: 'review_proposals',
    // Layer-1 floor: anyOf read|write (list is read, reject/accept are write).
    requiredScope: { anyOf: [MEMORY_READ_SCOPE, MEMORY_WRITE_SCOPE] },
    config: {
      title: 'Review Proposals',
      description:
        'List proposals awaiting review (optionally by status), reject one, or accept one. Four kinds are reviewed the same way: consolidation proposals, where accepting materializes the proposed edge and a supersedes/updates edge also closes the predecessor; extracted-fact proposals, where accepting writes the structured fact so `get_facts` can read it; resolution proposals; and retention proposals from the forgetting pass. Accept and reject take the proposal id either way. Reject and accept require the write scope.',
      inputSchema: reviewProposalsInputSchema,
      outputSchema: reviewProposalsOutputV5Schema,
      // Per-action (list is a read; reject/accept are writes), so the hints
      // describe the write path. destructiveHint: false: accepting materializes
      // an edge, and a supersedes/updates edge CLOSES the predecessor's validity
      // rather than deleting it — append-and-supersede (hard rule 1). Rejecting
      // records a rejection. Neither is repeatable, so idempotentHint: false.
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async handler(args, ctx) {
      const input = reviewProposalsInputSchema.parse(args)
      return runReviewProposals(input, ctx)
    },
  }

  return [configureScopeTool, describeEnvironmentTool, reviewProposalsTool]
}
