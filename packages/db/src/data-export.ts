// SPDX-License-Identifier: Apache-2.0
// Full-account data-export read (GDPR Art. 20 portability). SQL ONLY
// (hard rule 5): the core wrapper (read/export.ts) owns the withTenant boundary
// and the envelope shaping; transports stay thin.
//
// UNBOUNDED BY DESIGN: unlike the dashboard list (memory-read.ts, LIVE-only +
// paged), a portability export must return EVERY row the user owns — including
// superseded memories and closed bi-temporal fact generations (docs/concepts/memory-model.mdx keeps
// them; the export must too). It is therefore deliberately not paged. TENANT
// ISOLATION IS TWO-LAYER (defense in depth): each table read runs inside
// withTenant(), where RLS scopes the tenant-owned tables to the caller, AND
// carries an explicit caller-bound `user_id = userId` predicate (the same userId
// the caller passed into withTenant(), facts-read.ts precedent) — an export
// aggregates a tenant's ENTIRE dataset, so its isolation must never rest on a
// single mechanism. The `users` table is the pre-tenant SYSTEM table (no RLS)
// and is keyed by id = userId, exactly as users-read.ts does for /me.
//
// CONSISTENT SNAPSHOT: the multi-table read is correct only under a single
// snapshot — under READ COMMITTED a concurrent write/import between SELECTs could
// surface a dangling child (e.g. a fact whose parent memory is unseen) or
// mismatched counts. The core wrapper (read/export.ts) runs this whole function
// in ONE `{ isolationLevel: 'repeatable read' }` withTenant transaction, so every
// SELECT below shares one snapshot.
//
// COMPLETENESS: includes the OTHER tenant PII the model stores — `memory_events`
// (append-only audit payloads from imports), `consolidation_proposals`
// (generated rationales), `fact_proposals` (staged subject/predicate/value
// candidates awaiting review — user content that is not yet a `facts` row, so
// the facts section alone does not cover it), and `agent_sessions` (lease,
// briefing stamp, last-message excerpt) — AND the typed memory graph: `memory_edges`
// (supersedes/updates/extends/derives, docs/concepts/memory-model.mdx), so the archive captures the
// user's memory STRUCTURE, not just isolated rows. The runtime role has SELECT on
// all three; export is read-only, so the append-only grant is irrelevant here.
// Also includes the user-owned COST/USAGE rows — `user_budgets` and `llm_usage` —
// both RLS-scoped (tenantPolicy) so they share the same caller-only guarantee. An
// optional {@link ExportEnricher} (injected by a platform extension) can add
// user-owned rows to the archive under `extensions`; self-host adds none.
//
// Content discipline (hard rule 6): this layer returns content/topic/subject/
// value to assemble the OWNER's own export (its JTBD, like getMemoryById) but
// logs NOTHING; callers log ids/counts only and never the password hash, which is
// never selected here.
import type {
  BriefedMemory,
  BriefingSelectorV2Input,
  JudgmentMode,
  RetrievalScopeMode,
  WatchedMemory,
  WriteScopeMode,
} from '@3ngram/schema'
import { asc, eq, sql } from 'drizzle-orm'
import type { TenantTx } from './client.js'
import { RESOLUTION_PROPOSAL_COLUMNS, type ResolutionProposalRow } from './resolution-proposals.js'
import { RETENTION_PROPOSAL_COLUMNS, type RetentionProposalRow } from './retention-proposals.js'
import { agentSessions } from './schema/agent-sessions.js'
import { userBudgets } from './schema/budget.js'
import {
  userJudgmentPolicy,
  userProfileAttributes,
  userRetrievalPolicy,
  users,
  userWriteScopePolicy,
} from './schema/identity.js'
import {
  commitments,
  consolidationProposals,
  factProposals,
  facts,
  memories,
  memoryEdges,
  memoryEvents,
  resolutionProposals,
  retentionProposals,
  scopes,
} from './schema/memory.js'
import { llmUsage } from './schema/ops.js'

/** The account identity for an export — never the password hash. */
export interface ExportAccountRow {
  id: string
  email: string
  emailVerifiedAt: Date | null
  createdAt: Date
  updatedAt: Date
}

/** A full memory row for an export (every lifecycle state, content included). */
export interface ExportMemoryRow {
  id: string
  memoryType: string
  topic: string
  content: string
  scope: string
  project: string | null
  status: string
  tags: string[]
  validFrom: Date
  validTo: Date | null
  recordedAt: Date
  createdAt: Date
  updatedAt: Date
  /** Last "reviewed, still valid" stamp (issue #218); null until reaffirmed. */
  lastReviewedAt: Date | null
}

/** A full fact row for an export (every bi-temporal generation). */
export interface ExportFactRow {
  sourceFactProposalId: string | null
  id: string
  memoryId: string
  subject: string
  predicate: string
  value: string
  confidence: number | null
  /** Writer-declared basis; null is unknown. */
  basis: string | null
  validFrom: Date
  validTo: Date | null
  recordedAt: Date
  createdAt: Date
}

/** A full commitment row for an export. */
export interface ExportCommitmentRow {
  id: string
  memoryId: string
  status: string
  owner: string | null
  dueAt: Date | null
  recurrence: unknown
  nextSurfacingAt: Date | null
  resolvedAt: Date | null
  /** Reason given with the latest transition (issue #234); user content. */
  lastResolutionReason: string | null
  /** The explicit done-condition (issue #662); user content. */
  doneWhen: string | null
  createdAt: Date
  updatedAt: Date
}

/** A scope (user-defined label set) row for an export. */
export interface ExportScopeRow {
  id: string
  name: string
  aliases: string[]
  createdAt: Date
}

/** A memory-event audit row for an export — includes the (PII-bearing) payload. */
export interface ExportMemoryEventRow {
  id: string
  memoryId: string
  eventKind: string
  actorKind: string
  payload: unknown
  createdAt: Date
}

/** A typed memory-graph edge for an export (supersedes/updates/extends/derives). */
export interface ExportEdgeRow {
  sourceConsolidationProposalId: string | null
  sourceRetentionProposalId: string | null
  id: string
  fromId: string
  toId: string
  edgeType: string
  createdBy: string
  createdAt: Date
}

/** A consolidation-proposal row for an export — includes the (PII-bearing) rationale. */
export interface ExportProposalRow {
  id: string
  fromId: string
  toId: string
  edgeType: string
  memoryType: string
  similarity: number
  rationale: string | null
  status: string
  decidedAt: Date | null
  createdAt: Date
}

/**
 * A staged fact-proposal row for an export — the extractor's (subject,
 * predicate, value) candidate awaiting review, including the (PII-bearing)
 * rationale. Unlike {@link ExportFactRow} there is no `recordedAt`: a proposal
 * is not yet an assertion, so it has no transaction-time generation. Its
 * validity window is nullable for the same reason (fact_proposals allows an
 * undated candidate; the reviewer supplies the window on accept).
 */
export interface ExportFactProposalRow {
  id: string
  memoryId: string
  subject: string
  predicate: string
  value: string
  confidence: number | null
  validFrom: Date | null
  validTo: Date | null
  memoryType: string
  rationale: string | null
  status: string
  decidedAt: Date | null
  createdAt: Date
}

/**
 * A user-budget row for an export — the period window + optional operator cap
 * override. `capUsdOverride` is the numeric(20,12) column surfaced as a
 * decimal string (drizzle), NULL meaning "use the tier cap". One row per user.
 */
export interface ExportBudgetRow {
  id: string
  capUsdOverride: string | null
  periodStart: Date | null
  periodEnd: Date | null
  updatedAt: Date
}

/**
 * An llm_usage row for an export — per-call cost/token accounting. Carries
 * operation/model/token counts/cost ONLY — never embedded text or vectors (hard
 * rule 6). `costUsd` is the numeric(20,12) column as a decimal string (drizzle).
 */
export interface ExportLlmUsageRow {
  id: string
  operation: string
  model: string
  inputTokens: number
  outputTokens: number
  costUsd: string | null
  createdAt: Date
}

/** Onboarding "About you" profiling row for a portability export. */
export interface ExportUserProfileRow {
  role: string | null
  useCase: string | null
  aiTools: string[] | null
  referralSource: string | null
  createdAt: Date
  updatedAt: Date
}

/** A stored retrieval-scope policy row for a portability export. */
export interface ExportRetrievalPolicyRow {
  mode: RetrievalScopeMode
  defaultScope: string | null
  createdAt: Date
  updatedAt: Date
}

/** A stored write-scope policy row for a portability export (issue #235). */
export interface ExportWriteScopePolicyRow {
  mode: WriteScopeMode
  defaultScope: string | null
  createdAt: Date
  updatedAt: Date
}

/** A resolution proposal (issue #229) for a portability export (minus tenant id). */
export type ExportResolutionProposalRow = ResolutionProposalRow

/** A forgetting-pass verdict (docs/concepts/forgetting-pass.mdx) for a portability export (minus tenant id). */
export type ExportRetentionProposalRow = RetentionProposalRow

/** A stored judgment opt-in row for a portability export (issue #225). */
export interface ExportJudgmentPolicyRow {
  mode: JudgmentMode
  createdAt: Date
  updatedAt: Date
}

/** An agent_sessions row for a portability export (minus tenant id). */
export interface ExportAgentSessionRow {
  id: string
  agent: string
  sessionId: string
  source: string
  project: string | null
  scope: string | null
  selector: BriefingSelectorV2Input
  openedAt: Date
  closedAt: Date | null
  lastSeenAt: Date
  activationEpoch: number
  briefingDeliveredAt: Date | null
  briefedMemories: BriefedMemory[]
  /** Ids and last delivered states; null when the run is not tracked. */
  watchedMemories: WatchedMemory[] | null
}

/** An account this login may authorize a connector for (issue #639). */
export interface ExportAccountGrantRow {
  accountUserId: string
  label: string
}

/** A login that may authorize a connector for this account (issue #653). */
export interface ExportAccountLoginRow {
  loginUserId: string
  label: string
}

/** The complete user-owned dataset for a portability export. */
export interface UserDataExport {
  account: ExportAccountRow
  memories: ExportMemoryRow[]
  facts: ExportFactRow[]
  commitments: ExportCommitmentRow[]
  scopes: ExportScopeRow[]
  edges: ExportEdgeRow[]
  memoryEvents: ExportMemoryEventRow[]
  proposals: ExportProposalRow[]
  factProposals: ExportFactProposalRow[]
  resolutionProposals: ExportResolutionProposalRow[]
  retentionProposals: ExportRetentionProposalRow[]
  agentSessions: ExportAgentSessionRow[]
  userBudgets: ExportBudgetRow[]
  llmUsage: ExportLlmUsageRow[]
  /** Onboarding profiling; null if the user never answered. */
  profile: ExportUserProfileRow | null
  /** Stored retrieval policy; null if the user never configured one. */
  retrievalPolicy: ExportRetrievalPolicyRow | null
  /** Stored write-scope policy; null if the user never configured one. */
  writeScopePolicy: ExportWriteScopePolicyRow | null
  /** Stored judgment opt-in; null if the user never set one (= off). */
  judgmentPolicy: ExportJudgmentPolicyRow | null
  /**
   * The other accounts this user may authorize as a login, with the label a
   * deployment gave each: what `auth_list_account_grants` answers, so an
   * account that is erased or has no verified email is left out. Empty on
   * self-host, which writes no grant.
   */
  accountGrants: ExportAccountGrantRow[]
  /**
   * The other logins that may authorize this account, by user id and grant
   * label: what `auth_list_account_logins` answers, unverified logins included.
   * No email or other data of the login. Empty on self-host.
   */
  accountLogins: ExportAccountLoginRow[]
  /**
   * What an {@link ExportEnricher} returned, keyed by the name the deployment
   * gave each set of rows. Namespaced so an extra key can never overwrite an
   * engine field. Absent when no enricher is injected (self-host).
   */
  extensions?: Record<string, unknown>
}

/**
 * Injected hook that returns ADDITIONAL user-owned rows for the export (e.g.
 * platform-specific records), keyed by name. The archive carries them under
 * `extensions`, and the route serializes them with `JSON.stringify`, so every
 * value must be JSON-serializable (a bigint makes the export fail). Runs inside
 * the SAME withTenant snapshot transaction. Self-host injects none, so the base
 * archive is returned unchanged.
 */
export type ExportEnricher = (tx: TenantTx, userId: string) => Promise<Record<string, unknown>>

/**
 * Read the complete user-owned dataset for `userId` inside one withTenant
 * transaction so the export is a consistent snapshot. RLS plus the explicit
 * caller-bound `user_id = userId` predicate on every tenant-table read scope the
 * archive to the caller (module header); the `users` row is keyed by id. The account
 * row is an INVARIANT (the caller just authenticated as this id) — its absence is
 * thrown by the core wrapper, not handled here.
 *
 * When `enrich` is supplied, its result is returned as `extensions` on the archive,
 * read in the same transaction (self-host passes none, so the base is returned unchanged).
 *
 * It cannot see an actor: a deployment route must not serve this to an act-as token.
 *
 * @param tx      The withTenant transaction (RLS context already established).
 * @param userId  The authenticated tenant whose `users` row is keyed by id.
 * @param enrich  Optional platform hook adding extra user-owned rows.
 */
export async function readUserDataExport(
  tx: TenantTx,
  userId: string,
  enrich?: ExportEnricher,
): Promise<UserDataExport | undefined> {
  const [account] = await tx
    .select({
      id: users.id,
      email: users.email,
      emailVerifiedAt: users.emailVerifiedAt,
      createdAt: users.createdAt,
      updatedAt: users.updatedAt,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1)
  if (account === undefined) return undefined

  const memoryRows = await tx
    .select({
      id: memories.id,
      memoryType: memories.memoryType,
      topic: memories.topic,
      content: memories.content,
      scope: memories.scope,
      project: memories.project,
      status: memories.status,
      tags: memories.tags,
      validFrom: memories.validFrom,
      validTo: memories.validTo,
      recordedAt: memories.recordedAt,
      createdAt: memories.createdAt,
      updatedAt: memories.updatedAt,
      lastReviewedAt: memories.lastReviewedAt,
    })
    .from(memories)
    .where(eq(memories.userId, userId))
    .orderBy(asc(memories.createdAt), asc(memories.id))

  const factRows = await tx
    .select({
      id: facts.id,
      sourceFactProposalId: facts.sourceFactProposalId,
      memoryId: facts.memoryId,
      subject: facts.subject,
      predicate: facts.predicate,
      value: facts.value,
      confidence: facts.confidence,
      basis: facts.basis,
      validFrom: facts.validFrom,
      validTo: facts.validTo,
      recordedAt: facts.recordedAt,
      createdAt: facts.createdAt,
    })
    .from(facts)
    .where(eq(facts.userId, userId))
    .orderBy(asc(facts.createdAt), asc(facts.id))

  const commitmentRows = await tx
    .select({
      id: commitments.id,
      memoryId: commitments.memoryId,
      status: commitments.status,
      owner: commitments.owner,
      dueAt: commitments.dueAt,
      recurrence: commitments.recurrence,
      nextSurfacingAt: commitments.nextSurfacingAt,
      resolvedAt: commitments.resolvedAt,
      lastResolutionReason: commitments.lastResolutionReason,
      doneWhen: commitments.doneWhen,
      createdAt: commitments.createdAt,
      updatedAt: commitments.updatedAt,
    })
    .from(commitments)
    .where(eq(commitments.userId, userId))
    .orderBy(asc(commitments.createdAt), asc(commitments.id))

  const scopeRows = await tx
    .select({
      id: scopes.id,
      name: scopes.name,
      aliases: scopes.aliases,
      createdAt: scopes.createdAt,
    })
    .from(scopes)
    .where(eq(scopes.userId, userId))
    .orderBy(asc(scopes.name))

  const edgeRows = await tx
    .select({
      id: memoryEdges.id,
      sourceConsolidationProposalId: memoryEdges.sourceConsolidationProposalId,
      sourceRetentionProposalId: memoryEdges.sourceRetentionProposalId,
      fromId: memoryEdges.fromId,
      toId: memoryEdges.toId,
      edgeType: memoryEdges.edgeType,
      createdBy: memoryEdges.createdBy,
      createdAt: memoryEdges.createdAt,
    })
    .from(memoryEdges)
    .where(eq(memoryEdges.userId, userId))
    .orderBy(asc(memoryEdges.createdAt), asc(memoryEdges.id))

  const eventRows = await tx
    .select({
      id: memoryEvents.id,
      memoryId: memoryEvents.memoryId,
      eventKind: memoryEvents.eventKind,
      actorKind: memoryEvents.actorKind,
      payload: memoryEvents.payload,
      createdAt: memoryEvents.createdAt,
    })
    .from(memoryEvents)
    .where(eq(memoryEvents.userId, userId))
    .orderBy(asc(memoryEvents.createdAt), asc(memoryEvents.id))

  const proposalRows = await tx
    .select({
      id: consolidationProposals.id,
      fromId: consolidationProposals.fromId,
      toId: consolidationProposals.toId,
      edgeType: consolidationProposals.edgeType,
      memoryType: consolidationProposals.memoryType,
      similarity: consolidationProposals.similarity,
      rationale: consolidationProposals.rationale,
      status: consolidationProposals.status,
      decidedAt: consolidationProposals.decidedAt,
      createdAt: consolidationProposals.createdAt,
    })
    .from(consolidationProposals)
    .where(eq(consolidationProposals.userId, userId))
    .orderBy(asc(consolidationProposals.createdAt), asc(consolidationProposals.id))

  const factProposalRows = await tx
    .select({
      id: factProposals.id,
      memoryId: factProposals.memoryId,
      subject: factProposals.subject,
      predicate: factProposals.predicate,
      value: factProposals.value,
      confidence: factProposals.confidence,
      validFrom: factProposals.validFrom,
      validTo: factProposals.validTo,
      memoryType: factProposals.memoryType,
      rationale: factProposals.rationale,
      status: factProposals.status,
      decidedAt: factProposals.decidedAt,
      createdAt: factProposals.createdAt,
    })
    .from(factProposals)
    .where(eq(factProposals.userId, userId))
    .orderBy(asc(factProposals.createdAt), asc(factProposals.id))

  const resolutionProposalRows = await tx
    .select(RESOLUTION_PROPOSAL_COLUMNS)
    .from(resolutionProposals)
    .where(eq(resolutionProposals.userId, userId))
    .orderBy(asc(resolutionProposals.createdAt), asc(resolutionProposals.id))

  const retentionProposalRows = await tx
    .select(RETENTION_PROPOSAL_COLUMNS)
    .from(retentionProposals)
    .where(eq(retentionProposals.userId, userId))
    .orderBy(asc(retentionProposals.createdAt), asc(retentionProposals.id))

  const agentSessionRows = await tx
    .select({
      id: agentSessions.id,
      agent: agentSessions.agent,
      sessionId: agentSessions.sessionId,
      source: agentSessions.source,
      project: agentSessions.project,
      scope: agentSessions.scope,
      selector: agentSessions.selector,
      openedAt: agentSessions.openedAt,
      closedAt: agentSessions.closedAt,
      lastSeenAt: agentSessions.lastSeenAt,
      activationEpoch: agentSessions.activationEpoch,
      briefingDeliveredAt: agentSessions.briefingDeliveredAt,
      briefedMemories: agentSessions.briefedMemories,
      watchedMemories: agentSessions.watchedMemories,
    })
    .from(agentSessions)
    .where(eq(agentSessions.userId, userId))
    .orderBy(asc(agentSessions.openedAt), asc(agentSessions.id))

  const budgetRows = await tx
    .select({
      id: userBudgets.id,
      capUsdOverride: userBudgets.capUsdOverride,
      periodStart: userBudgets.periodStart,
      periodEnd: userBudgets.periodEnd,
      updatedAt: userBudgets.updatedAt,
    })
    .from(userBudgets)
    .where(eq(userBudgets.userId, userId))
    .orderBy(asc(userBudgets.updatedAt), asc(userBudgets.id))

  const usageRows = await tx
    .select({
      id: llmUsage.id,
      operation: llmUsage.operation,
      model: llmUsage.model,
      inputTokens: llmUsage.inputTokens,
      outputTokens: llmUsage.outputTokens,
      costUsd: llmUsage.costUsd,
      createdAt: llmUsage.createdAt,
    })
    .from(llmUsage)
    .where(eq(llmUsage.userId, userId))
    .orderBy(asc(llmUsage.createdAt), asc(llmUsage.id))

  const [profileRow] = await tx
    .select({
      role: userProfileAttributes.role,
      useCase: userProfileAttributes.useCase,
      aiTools: userProfileAttributes.aiTools,
      referralSource: userProfileAttributes.referralSource,
      createdAt: userProfileAttributes.createdAt,
      updatedAt: userProfileAttributes.updatedAt,
    })
    .from(userProfileAttributes)
    .where(eq(userProfileAttributes.userId, userId))
    .limit(1)

  const [retrievalPolicyRow] = await tx
    .select({
      mode: userRetrievalPolicy.mode,
      defaultScope: userRetrievalPolicy.defaultScope,
      createdAt: userRetrievalPolicy.createdAt,
      updatedAt: userRetrievalPolicy.updatedAt,
    })
    .from(userRetrievalPolicy)
    .where(eq(userRetrievalPolicy.userId, userId))
    .limit(1)

  const [writeScopePolicyRow] = await tx
    .select({
      mode: userWriteScopePolicy.mode,
      defaultScope: userWriteScopePolicy.defaultScope,
      createdAt: userWriteScopePolicy.createdAt,
      updatedAt: userWriteScopePolicy.updatedAt,
    })
    .from(userWriteScopePolicy)
    .where(eq(userWriteScopePolicy.userId, userId))
    .limit(1)

  const [judgmentPolicyRow] = await tx
    .select({
      mode: userJudgmentPolicy.mode,
      createdAt: userJudgmentPolicy.createdAt,
      updatedAt: userJudgmentPolicy.updatedAt,
    })
    .from(userJudgmentPolicy)
    .where(eq(userJudgmentPolicy.userId, userId))
    .limit(1)

  // account_grants is closed to the runtime role; its definer lists for the
  // login the transaction is bound to (or for an unbound owner connection).
  const accountGrantRows = await tx.execute<{ account_user_id: string; label: string }>(
    sql`SELECT account_user_id, label FROM auth_list_account_grants(${userId}::uuid)`,
  )

  // The reverse direction. Its definer answers only a transaction bound to userId.
  const accountLoginRows = await tx.execute<{ login_user_id: string; label: string }>(
    sql`SELECT login_user_id, label FROM auth_list_account_logins(${userId}::uuid)`,
  )

  const base: UserDataExport = {
    account,
    memories: memoryRows,
    facts: factRows,
    commitments: commitmentRows,
    scopes: scopeRows,
    edges: edgeRows,
    memoryEvents: eventRows,
    proposals: proposalRows,
    factProposals: factProposalRows,
    resolutionProposals: resolutionProposalRows,
    retentionProposals: retentionProposalRows,
    agentSessions: agentSessionRows,
    userBudgets: budgetRows,
    llmUsage: usageRows,
    profile: profileRow ?? null,
    retrievalPolicy: retrievalPolicyRow ?? null,
    writeScopePolicy: writeScopePolicyRow ?? null,
    judgmentPolicy: judgmentPolicyRow ?? null,
    accountGrants: accountGrantRows.rows.map((row) => ({
      accountUserId: row.account_user_id,
      label: row.label,
    })),
    accountLogins: accountLoginRows.rows.map((row) => ({
      loginUserId: row.login_user_id,
      label: row.label,
    })),
  }
  if (enrich === undefined) return base
  // The platform hook's extra user-owned rows ride under `extensions`, read in the
  // same snapshot. Namespaced so a hook key can never replace an engine field.
  return { ...base, extensions: await enrich(tx, userId) }
}
