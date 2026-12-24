// SPDX-License-Identifier: Apache-2.0
// Per-user retrieval-scope policy (issue #47, epic #42).
//
// The contract for binding a session's READS to a scope: a per-user setting
// with three modes — `off` (today's behavior), `default` (an unscoped read is
// narrowed to the configured scope and the response ECHOES `appliedScope`,
// never silently), `require` (an unscoped read is a typed error naming the
// registered scopes). Managed through a NEW `configure_scope` ACTION VARIANT
// (`set_retrieval_default`) — the action union grows, no new tool slot — and
// REPORTED via an additive `describe_environment` output field.
//
// A SEPARATE module from mcp.ts (which is past the 500-line file cap) so the
// contract stays bounded and reviewable (get-memories.ts / search-cursor.ts
// precedent) — same one-validation-boundary rules (hard rule 2), same
// composed-schema pattern (successor schemas compose over shipped ones;
// shipped variants stay byte-identical).
import { z } from 'zod'
import { briefingToolOutputV3Schema, handoffToolOutputV3Schema } from './briefing-bounds.js'
import {
  configureScopeInputSchema,
  configureScopeOutputSchema,
  describeEnvironmentOutputSchema,
  scopeNameSchema,
  searchToolOutputSchema,
} from './mcp.js'
import { OPEN_OUTPUT_META } from './output-openness.js'
import { dashboardSearchResponseSchema } from './rest.js'
import { searchHitCompactSchema, searchToolOutputV2Schema } from './search-cursor.js'

/**
 * The retrieval-scope enforcement mode. Single source for the DB CHECK
 * (packages/db enumCheckSql — the Zod→CHECK strategy) and every transport:
 *
 * - `off`     : no enforcement — an unscoped read behaves exactly as shipped.
 * - `default` : an unscoped read (no `scope` filter on search; selector
 *   `kind: 'all'` on briefing/handoff) is narrowed to the configured scope and
 *   the response echoes `appliedScope` — narrowing is never silent.
 * - `require` : an unscoped read is a typed error naming the registered
 *   scopes — forces explicitness; recommended for privacy-sensitive use.
 */
export const retrievalScopeModeSchema = z.enum(['off', 'default', 'require'])
export type RetrievalScopeMode = z.infer<typeof retrievalScopeModeSchema>

/**
 * Schema-owned mode-to-scope requirements. The DB package consumes this same
 * declarative record when generating its consistency CHECK, so adding a mode
 * cannot leave transport validation and storage constraints out of sync.
 */
export const retrievalScopePolicyScopeRequirements = {
  off: 'forbidden',
  default: 'required',
  require: 'forbidden',
} as const satisfies Record<RetrievalScopeMode, 'required' | 'forbidden'>

function hasConsistentPolicyScope(policy: {
  mode: RetrievalScopeMode
  scope: string | null
}): boolean {
  const hasScope = policy.scope !== null
  return (retrievalScopePolicyScopeRequirements[policy.mode] === 'required') === hasScope
}

/**
 * The stored policy as every surface reports it: the mode plus the configured
 * scope. CONSISTENCY IS ENFORCED, not advisory (refinement, same discipline as
 * the get-memories/search-cursor output contracts): `default` REQUIRES a
 * scope (there is nothing to apply without one); `require`/`off` FORBID one
 * (neither mode ever applies a scope, so a carried value could only drift).
 * The DB row carries the same CHECK (packages/db user_retrieval_policy).
 */
export const retrievalScopePolicySchema = z
  .object({
    mode: retrievalScopeModeSchema,
    scope: scopeNameSchema.nullable(),
  })
  .strict()
  .meta(OPEN_OUTPUT_META)
  .refine(hasConsistentPolicyScope, {
    message: "mode 'default' requires a scope; 'require' and 'off' take scope: null",
    path: ['scope'],
  })
export type RetrievalScopePolicy = z.infer<typeof retrievalScopePolicySchema>

/**
 * The NEW `configure_scope` action variant: set (or clear) the per-user
 * retrieval-scope policy. All three fields are REQUIRED (`.strict()`, no
 * defaults) so a caller states the full policy in one atomic action — there is
 * no partial update to mis-merge. The same mode↔scope consistency refinement
 * as {@link retrievalScopePolicySchema} applies at this ONE boundary (hard
 * rule 2); "scope exists in the registry" is the handler's semantic check
 * (registry state is not a shape concern).
 */
export const setRetrievalDefaultInputSchema = z
  .object({
    action: z.literal('set_retrieval_default'),
    scope: scopeNameSchema.nullable(),
    mode: retrievalScopeModeSchema,
  })
  .strict()
  .refine(hasConsistentPolicyScope, {
    message: "mode 'default' requires a scope; 'require' and 'off' take scope: null",
    path: ['scope'],
  })
export type SetRetrievalDefaultInput = z.infer<typeof setRetrievalDefaultInputSchema>

/**
 * `configure_scope` input V2: the shipped action union COMPOSED with the new
 * `set_retrieval_default` variant — the shipped variants ride through
 * UNTOUCHED (byte-stable growth, the issue-#47 design: action unions grow, no
 * new tool slot; same composition pattern as searchQueryV3Schema).
 */
export const configureScopeInputV2Schema = z.discriminatedUnion('action', [
  ...configureScopeInputSchema.options,
  setRetrievalDefaultInputSchema,
])
export type ConfigureScopeInputV2 = z.infer<typeof configureScopeInputV2Schema>

/**
 * `configure_scope` output V2: the shipped result union COMPOSED with the new
 * `retrieval_default_set` variant, which echoes the STORED policy (the
 * consistency-refined record — what the next `describe_environment` will
 * report), so a caller never has to re-read to confirm the setting.
 */
export const configureScopeOutputV2Schema = z.discriminatedUnion('action', [
  ...configureScopeOutputSchema.options,
  z
    .object({
      action: z.literal('retrieval_default_set'),
      policy: retrievalScopePolicySchema,
    })
    .strict()
    .meta(OPEN_OUTPUT_META),
])
export type ConfigureScopeOutputV2 = z.infer<typeof configureScopeOutputV2Schema>

/**
 * `describe_environment` output V2: the shipped report EXTENDED with the
 * active retrieval-scope policy (additive field, issue #47). ALWAYS present —
 * a user who never configured one reports `{ mode: 'off', scope: null }`, so
 * a session can rely on the field to know how its reads will behave.
 * REDACTION posture unchanged (hard rule 6): the field carries a bounded mode
 * enum and a registered scope NAME (a user label) — never an env value, DSN,
 * key, or base URL.
 */
export const describeEnvironmentOutputV2Schema = describeEnvironmentOutputSchema
  .safeExtend({
    retrievalScopePolicy: retrievalScopePolicySchema,
  })
  .meta(OPEN_OUTPUT_META)
export type DescribeEnvironmentOutputV2 = z.infer<typeof describeEnvironmentOutputV2Schema>

// ---------------------------------------------------------------------------
// appliedScope read-surface echoes (layer 3 wiring)
// ---------------------------------------------------------------------------

/**
 * The `appliedScope` echo field every policy-aware read result composes in:
 * PRESENT exactly when the policy narrowed an unscoped call to its configured
 * scope (mode `default`) — narrowing is never silent; OMITTED when nothing was
 * narrowed (mode `off`, no policy row, or an explicitly scoped call), so an
 * `off` response stays byte-identical to the shipped output.
 */
const appliedScopeField = {
  appliedScope: scopeNameSchema
    .optional()
    .describe(
      'Scope your retrieval-scope policy applied to this unscoped call (mode default). Absent when nothing was narrowed.',
    ),
} as const

/**
 * A pointer to one stronger match outside the caller's type/project filter
 * (issue #768). No content or excerpt: read it by id with get_memories.
 */
const outsideFilterField = {
  outsideFilter: searchHitCompactSchema
    .optional()
    .describe(
      'A clearly stronger match that your memoryType(s) or project filter excluded. It is NOT part of hits. Read it with get_memories, or search again without that filter. Never crosses a scope filter or default scope. Absent when there is none.',
    ),
} as const

/** The most archived matches a ranked search counts (issue #607). */
export const ARCHIVED_MATCH_CAP = 20

/** Count of archived rows matching the query and filters; no row is returned. */
export const archivedMatchesSchema = z
  .object({
    count: z.number().int().min(0).max(ARCHIVED_MATCH_CAP),
    capped: z.boolean().describe('True when more than count rows match.'),
  })
  .strict()
  .meta(OPEN_OUTPUT_META)
export type ArchivedMatches = z.infer<typeof archivedMatchesSchema>

const archivedMatchesField = {
  archivedMatches: archivedMatchesSchema
    .optional()
    .describe(
      'Archived memories whose text matches this query under the same filters; none are in hits. To read them, search again with status "archived". Absent when not counted: status or asOf set, a cursor, or chronological order. 0 does not rule out a match by meaning alone.',
    ),
} as const

/**
 * MCP `search` output V3: the shipped cursor envelope
 * ({@link searchToolOutputV2Schema} — its count/nextCursor/projection
 * refinements carry through the `.safeExtend()` composition) plus the
 * {@link appliedScopeField} echo and the {@link outsideFilterField} pointer.
 */
export const searchToolOutputV3Schema = searchToolOutputV2Schema
  .safeExtend({ ...appliedScopeField, ...outsideFilterField })
  .meta(OPEN_OUTPUT_META)
export type SearchToolOutputV3 = z.infer<typeof searchToolOutputV3Schema>

/** MCP `search` output V4: V3 plus {@link archivedMatchesField} (ADR-0011). */
export const searchToolOutputV4Schema = searchToolOutputV3Schema
  .safeExtend(archivedMatchesField)
  .meta(OPEN_OUTPUT_META)
export type SearchToolOutputV4 = z.infer<typeof searchToolOutputV4Schema>

/**
 * REST `POST /api/v1/search` response V2: the shipped hits+count mirror
 * ({@link searchToolOutputSchema}) plus the {@link appliedScopeField} echo —
 * REST parity rides the SAME injected policy, so it carries the same echo.
 */
export const searchRestResponseV2Schema = searchToolOutputSchema
  .safeExtend(appliedScopeField)
  .meta(OPEN_OUTPUT_META)
export type SearchRestResponseV2 = z.infer<typeof searchRestResponseV2Schema>

/** REST `POST /api/v1/search` response V3: V2 plus the archived-match count. */
export const searchRestResponseV3Schema = searchRestResponseV2Schema
  .safeExtend(archivedMatchesField)
  .meta(OPEN_OUTPUT_META)
export type SearchRestResponseV3 = z.infer<typeof searchRestResponseV3Schema>

/**
 * REST `POST /api/v1/dashboard/search` response V2: the shipped continuation
 * envelope plus the {@link appliedScopeField} echo (enforced on EVERY page of
 * a walk, so a continuation echoes identically to its first page).
 */
export const dashboardSearchResponseV2Schema =
  dashboardSearchResponseSchema.safeExtend(appliedScopeField)
export type DashboardSearchResponseV2 = z.infer<typeof dashboardSearchResponseV2Schema>

/**
 * `briefing` output V4: the selector-V3 envelope (its section-consistency
 * refinements and `scope_project` selector carry through) plus the
 * {@link appliedScopeField} echo. When present, the echoed `selector` is the
 * EFFECTIVE scope selector the policy substituted for the caller's
 * `kind: 'all'`.
 */
export const briefingToolOutputV4Schema = briefingToolOutputV3Schema
  .safeExtend(appliedScopeField)
  .meta(OPEN_OUTPUT_META)
export type BriefingToolOutputV4 = z.infer<typeof briefingToolOutputV4Schema>

/**
 * `handoff` output V4: the selector-V3 envelope (`scope_project` plus the
 * counts/truncated refinements) plus the {@link appliedScopeField} echo.
 */
export const handoffToolOutputV4Schema = handoffToolOutputV3Schema
  .safeExtend(appliedScopeField)
  .meta(OPEN_OUTPUT_META)
export type HandoffToolOutputV4 = z.infer<typeof handoffToolOutputV4Schema>
