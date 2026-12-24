// SPDX-License-Identifier: Apache-2.0
import { z } from 'zod'
import { doneWhenSchema } from './done-when.js'
import { isoDateTime } from './iso-datetime.js'
import { actorKindSchema, edgeTypeSchema, factBasisSchema, memoryTypeSchema } from './memory.js'
import { exceedsFractionalSecondPrecision } from './recorded-range.js'
import { scopeSchema } from './scope.js'
import { sessionRunIdSchema } from './session-run-id.js'

/**
 * Write-path input contracts. These are the validated
 * payloads the write path (`remember` / `revise`) accepts at the one validation
 * boundary (AGENTS.md hard rule 2): `packages/core` consumes parsed values and
 * never re-validates. The DB CHECK constraints these imply are listed in the PR
 * description for the 1A core slice — no migrations are added here.
 *
 * Field shapes mirror the `memories` columns (packages/db migration 0000):
 * topic/content/scope are NOT NULL, project is nullable, scope defaults to
 * 'personal'. The DB stores topic/content as unbounded `text`; the input
 * contract caps content at 2000 chars to honour the S5 capture-hook latency
 * budget — the same ceiling the Go
 * hook strips client-side. The cap is an input-contract concern, so no CHECK is
 * implied for it.
 */

/**
 * Per-write upper bound on raw content. One typed atom, not a session dump.
 * Originally the S5 capture-hook latency budget; capture is gone. Kept as the
 * native remember/revise ceiling so a debrief splits into several calls rather
 * than one 10k transcript (issue #166). Import uses a separate, larger bound.
 */
export const MAX_CONTENT_LENGTH = 2000

/**
 * The refusal for an over-cap `content` / `facts[].value` (#454): names the
 * field, its length AFTER trim, the cap and the overshoot, so an agent that
 * cannot count characters can trim or split once. Defined here once (hard rule
 * 2) and shared by every transport; carries lengths only, never the content
 * (hard rule 6). The cap and the generated JSON Schema (`maxLength`) are unchanged.
 */
const overCapMessage =
  (field: string, advice: string) =>
  (issue: { input?: unknown }): string => {
    const cap = MAX_CONTENT_LENGTH.toLocaleString('en-US')
    if (typeof issue.input !== 'string') return `${field} is over the ${cap} character cap`
    // Zod's .max counts code points, so count the same unit (an emoji is 1, not 2).
    const length = [...issue.input.trim()].length
    const over = (length - MAX_CONTENT_LENGTH).toLocaleString('en-US')
    return `${field} is ${length.toLocaleString('en-US')} characters, ${over} over the ${cap} cap; ${advice}`
  }

const CONTENT_ADVICE = 'trim it or split it into separate remember calls'
const FACT_VALUE_ADVICE = 'shorten it, or move the detail into content'

/** Maximum recovery detail exposed in a non-2xx REST response. */
export const MAX_REST_ERROR_DETAIL_LENGTH = 512

/** Every issue, with each union branch's own issues in place of the combined one. */
function leafIssues(issues: readonly z.core.$ZodIssue[]): z.core.$ZodIssue[] {
  return issues.flatMap((i) => (i.code === 'invalid_union' ? leafIssues(i.errors.flat()) : [i]))
}

/**
 * The over-cap refusal text carried by a ZodError, or undefined when no issue is
 * an over-cap `content` / fact `value` one, also when a union (revise) buries it
 * under other errors. Lets REST put the same message in `detail` without
 * re-validating; the text holds lengths, field names and indexes only, so it is
 * safe to surface. Every over-cap field is named, a fact by its index; messages
 * that together exceed the detail bound shrink to the first plus field names.
 * Other 2,000-capped fields (e.g. a proposal rejection rationale) keep their
 * bare 400.
 */
export function overCapDetail(error: { issues: readonly z.core.$ZodIssue[] }): string | undefined {
  const hits = leafIssues(error.issues)
    .filter(
      (i) =>
        i.code === 'too_big' &&
        i.origin === 'string' &&
        Number(i.maximum) === MAX_CONTENT_LENGTH &&
        (i.path.at(-1) === 'content' || i.path.at(-1) === 'value'),
    )
    .map((i) => {
      const field = i.path.join('.')
      return { field, text: i.path.at(-1) === 'value' ? `${field}: ${i.message}` : i.message }
    })
  const [first, ...rest] = hits
  if (first === undefined) return undefined
  const full = hits.map((hit) => hit.text).join(' | ')
  if (full.length <= MAX_REST_ERROR_DETAIL_LENGTH) return full
  // At most 17 hits (content + MAX_FACTS_PER_WRITE values: a longer array is
  // refused before its items are read), so the names always fit the bound.
  const names = rest.map((hit) => hit.field).join(', ')
  const cap = MAX_CONTENT_LENGTH.toLocaleString('en-US')
  return `${first.text} | also over the ${cap} cap: ${names}`
}

/** Topic is a short label, not a body — keep it scannable in lists. */
export const MAX_TOPIC_LENGTH = 256
/** Defensive ceiling on tag count; tags are categorisation, not payload. */
export const MAX_TAGS = 32
/** Per-tag length ceiling. */
export const MAX_TAG_LENGTH = 64

/**
 * A single categorisation tag. Free-form (unlike scope's closed-ish set) but
 * trimmed and bounded so callers can't smuggle a body into a tag.
 */
export const tagSchema = z.string().trim().min(1).max(MAX_TAG_LENGTH)
export type Tag = z.infer<typeof tagSchema>

/**
 * Optional project label. Mirrors the nullable `memories.project` column.
 * A memory written WITHOUT a project lands with project=NULL and is
 * invisible to a project-scoped briefing (`project = $project` never matches
 * NULL) — so commitments and blockers meant to surface in a project briefing
 * MUST carry this. The MCP server cannot infer a project; the caller supplies it.
 */
export const projectSchema = z.string().trim().min(1).max(256)
export type Project = z.infer<typeof projectSchema>

const tagsSchema = z.array(tagSchema).max(MAX_TAGS)

/**
 * Fields shared by every write. `remember` uses these directly; `revise`
 * extends them with the predecessor reference and edge intent.
 *
 * Implied DB CHECKs (for the 1A core slice, NOT added here):
 *   - memory_type ∈ MEMORY_TYPES  (already in migration 0000)
 *   - scope/topic/content NOT NULL (already in migration 0000)
 * The content/topic/tag length caps are input-contract ceilings, not CHECKs.
 */
export const rememberInputSchema = z
  .object({
    memoryType: memoryTypeSchema,
    topic: z.string().trim().min(1).max(MAX_TOPIC_LENGTH),
    content: z
      .string()
      .trim()
      .min(1)
      .max(MAX_CONTENT_LENGTH, { error: overCapMessage('content', CONTENT_ADVICE) }),
    /** Defaults to 'personal', matching the `memories.scope` column default. */
    scope: scopeSchema.default('personal'),
    project: projectSchema.optional(),
    tags: tagsSchema.default([]),
  })
  .strict()
export type RememberInput = z.infer<typeof rememberInputSchema>

/**
 * Upper bound on facts asserted by a single write. A memory states a handful of
 * measurable things; a longer list is a sign the caller is using the write path
 * as a bulk fact importer, which is what the import contract is for.
 */
export const MAX_FACTS_PER_WRITE = 16

/**
 * Maximum fractional-second digits a fact's validity instant may carry.
 *
 * WHY 3 (the same ceiling, for the same reason, as
 * MAX_RECORDED_BOUND_FRACTION_DIGITS on the facts-range READ bounds —
 * recorded-range.ts):
 * core's `toFactWrite` converts each instant with `new Date(iso)` on the way to
 * the db, and a JS Date holds MILLISECOND precision — while Postgres stores
 * `facts.valid_from`/`valid_to` at MICROSECOND precision. `...T00:00:00.1234567Z`
 * would therefore land as `.123`, silently moving the boundary of a bi-temporal
 * window: a generation would appear to open or close at an instant the caller
 * never asked for, and a subsequent range read against the true instant would
 * disagree with what was written. Rejected loudly at the one validation
 * boundary (hard rule 2) rather than truncated, so the write surface and the
 * read bounds enforce ONE precision contract.
 */
export const MAX_FACT_WRITE_FRACTION_DIGITS = 3

/** Schema-visible bound description — refinements vanish from emitted JSON Schema, so the limit must be advertised in prose too. */
function factBoundDescription(bound: 'start' | 'end'): string {
  const role =
    bound === 'start'
      ? 'Inclusive START of the fact’s valid-time window'
      : 'Exclusive END of the fact’s valid-time window (requires validFrom)'
  return `${role}, as an ISO-8601 instant. Use at most ${MAX_FACT_WRITE_FRACTION_DIGITS} fractional-second digits (millisecond precision) — a finer instant is rejected, never truncated. Omit (or null) to leave it unset.`
}

/**
 * DB-NULL semantics for the optional validity instants: an ISO-8601 string,
 * with `null` and `undefined` both meaning ABSENT — never the 1970 epoch, which
 * on validTo would mark a live fact as already closed.
 *
 * PRECISION IS CAPPED, NOT TRUNCATED: see {@link MAX_FACT_WRITE_FRACTION_DIGITS}.
 *
 * ISO STRING, NOT `z.date()`: this contract is aliased onto the `remember` MCP
 * tool, and an MCP server publishes its input schema as JSON Schema in
 * tools/list. A `z.date()` leg is unrepresentable there (it throws at
 * generation), and JSON has no date type anyway. This matches asOfSchema
 * (mcp.ts), the existing tool-facing instant contract; the string is converted
 * to a Date once, in core, on the way to the db.
 *
 * The import path's nullableTimestampSchema DOES admit a Date because it is a
 * programmatic/SDK contract, not a tool surface.
 */
const factInstantSchema = isoDateTime().refine(
  (value) => !exceedsFractionalSecondPrecision(value, MAX_FACT_WRITE_FRACTION_DIGITS),
  {
    message: `use at most ${MAX_FACT_WRITE_FRACTION_DIGITS} fractional-second digits (millisecond precision) — a finer instant would be silently truncated`,
  },
)
const factTimestampSchema = factInstantSchema.nullish().transform((value) => value ?? undefined)

/** What `confidence` means on a fact input, shared with the import contract. */
export const FACT_CONFIDENCE_DESCRIPTION =
  "The writer's probability that the value is correct, from 0 to 1. Self-reported and uncalibrated."

/** What `basis` means on a fact input, shared with the import contract. */
export const FACT_BASIS_DESCRIPTION =
  'How the writer knows the value. "stated": the owner said it or confirmed it. "observed": read from a source the writer can name, such as a file or a tool result. "inferred": concluded from other evidence. Omit when unknown.'

/**
 * One structured fact asserted by a write: the (subject, predicate, value)
 * projection of what the memory says, with an optional valid-time window.
 *
 * Shapes mirror importFactInputSchema minus `memoryId` (the memory is being
 * written in the same call) and `recordedAt` (knowledge time is now, by
 * definition, on a fresh write — only an importer replays it).
 *
 * The validity rules mirror the DB CHECK on the proposal table
 * (fact_proposals_validity_check) rather than the looser one on `facts`: a
 * `validTo` REQUIRES a `validFrom`, because an interval that ends but never
 * begins is unrepresentable downstream. Caught here, at the one validation
 * boundary, it is a field-level error instead of a constraint violation.
 */
export const factWriteSchema = z
  .object({
    subject: z.string().trim().min(1).max(256),
    predicate: z.string().trim().min(1).max(256),
    value: z
      .string()
      .trim()
      .min(1)
      .max(MAX_CONTENT_LENGTH, { error: overCapMessage('fact value', FACT_VALUE_ADVICE) }),
    confidence: z.number().min(0).max(1).optional().describe(FACT_CONFIDENCE_DESCRIPTION),
    basis: factBasisSchema.optional().describe(FACT_BASIS_DESCRIPTION),
    validFrom: factTimestampSchema.describe(factBoundDescription('start')),
    validTo: factTimestampSchema.describe(factBoundDescription('end')),
    cardinality: z
      .enum(['one', 'many'])
      .optional()
      .describe(
        'How this value relates to other values of the same subject and predicate. "one" (default): it replaces the current value, which ends at this value\'s validFrom. "many": the fact holds several values at once, and nothing is closed.',
      ),
  })
  .strict()
  .refine((fact) => fact.validTo === undefined || fact.validFrom !== undefined, {
    message: 'validTo requires a validFrom — a window cannot end before it begins',
    path: ['validFrom'],
  })
  // COMPARE INSTANTS, NOT STRINGS. The refine runs on the parsed ISO strings,
  // and `<=` on strings is LEXICOGRAPHIC: '.' (0x2E) sorts before 'Z' (0x5A),
  // so '2026-01-01T00:00:00Z' <= '2026-01-01T00:00:00.001Z' is false — a valid
  // 1ms window would be rejected, and the inverted pair accepted. Two
  // timestamps that differ only in precision are exactly what a model-written
  // call produces. isoDateTime() has already validated both, so Date.parse
  // cannot return NaN here.
  .refine(
    (fact) =>
      !(fact.validFrom && fact.validTo) || Date.parse(fact.validFrom) <= Date.parse(fact.validTo),
    {
      message: 'validFrom must not be after validTo',
      path: ['validTo'],
    },
  )
export type FactWriteInput = z.infer<typeof factWriteSchema>

/**
 * `remember` payload EXTENDED with the structured facts the memory asserts —
 * composed BESIDE {@link rememberInputSchema}, never replacing it (ADR-0011).
 *
 * That separation is load-bearing: {@link reviseInputSchema} extends the BASE,
 * so a `facts` key on a revise stays a strict-mode rejection. Facts belong to
 * the assertion that introduced them; a revision appends a NEW memory, and
 * silently carrying facts across would attribute them to the wrong row.
 *
 * An empty array is equivalent to omitting the key — the write path returns no
 * `factIds` for either.
 */
export const rememberWithFactsInputSchema = rememberInputSchema.safeExtend({
  facts: z.array(factWriteSchema).max(MAX_FACTS_PER_WRITE).optional(),
})
export type RememberWithFactsInput = z.infer<typeof rememberWithFactsInputSchema>

/**
 * Native-only session provenance field. NOT on {@link rememberInputSchema} —
 * import extends that schema, and `sessionRunId` is reserved for native writes
 * (docs/concepts/session-continuity.mdx). JSON key spelling matches
 * sessionProvenancePayloadSchema.
 */
export const sessionRunIdField = sessionRunIdSchema
  .nullable()
  .optional()
  .describe(
    'Opaque id of the current agent session run. Pass through from SessionStart. Omit or pass null to save without session attribution or session lifecycle changes. A run id not owned by this tenant fails the write.',
  )

/**
 * Who a commitment is owed by or assigned to: a short free-text label, never
 * inferred from the content (issue #165). Shared with the import contract so a
 * native and an imported owner obey one bound.
 */
export const commitmentOwnerSchema = z.string().trim().min(1).max(256)

/**
 * Native-only commitment lifecycle fields (issue #165). Explicit values only:
 * no parser guesses a deadline from prose, so an undated commitment stays
 * undated. NOT on {@link rememberInputSchema}: `revise` and import extend that
 * base, and a revise carries the predecessor's commitment row (deadline, owner,
 * identity) across supersession instead of re-stating it.
 *
 * `dueAt` reuses the fact-instant contract: an ISO-8601 string (JSON has no
 * date type), at most millisecond precision because core converts it with
 * `new Date()`, and `null` meaning the same as omitting it.
 */
const commitmentDueAtField = factTimestampSchema.describe(
  `Commitments only: the explicit deadline, as a UTC ISO-8601 instant ending in Z (e.g. 2026-11-30T17:00:00Z) with at most ${MAX_FACT_WRITE_FRACTION_DIGITS} fractional-second digits. Past this instant the commitment reads as overdue in briefing. Omit (or null) for an undated commitment; never inferred from content.`,
)
const commitmentOwnerField = commitmentOwnerSchema
  .optional()
  .describe('Commitments only: who owns the commitment, as a short label. Omit when unknown.')

const DONE_WHEN_FORMS =
  'a GitHub issue or pull request URL, or the memory id of a commitment or blocker'

/**
 * `doneWhen` (issue #662): the explicit done-condition, {@link doneWhenSchema}.
 * Declared, never inferred from the content. `null` means none, as for `dueAt`.
 * Whether a memory id names a commitment or blocker this tenant owns is a read,
 * checked in the write transaction.
 */
const commitmentDoneWhenField = doneWhenSchema
  .nullish()
  .transform((value) => value ?? undefined)
  .describe(
    `Commitments only: the explicit done-condition, ${DONE_WHEN_FORMS}. Omit (or null) for none; never inferred from content.`,
  )

/**
 * Reject a commitment-only VALUE on any other memory type. A silently dropped
 * value would look accepted to the caller; `null` (no value) is accepted on
 * every type. The issue is reported at the offending key, not at `memoryType`,
 * so an agent reading the validation error sees which argument to remove.
 */
function rejectCommitmentOnlyValues(
  input: { memoryType: string } & Partial<Record<CommitmentOnlyKey, unknown>>,
  ctx: z.RefinementCtx,
): void {
  if (input.memoryType === 'commitment') return
  for (const key of COMMITMENT_ONLY_KEYS) {
    if (input[key] === undefined || input[key] === null) continue
    ctx.addIssue({
      code: 'custom',
      message: `${key} applies to commitment memories only`,
      path: [key],
    })
  }
}
const COMMITMENT_ONLY_KEYS = ['dueAt', 'owner', 'doneWhen'] as const
type CommitmentOnlyKey = (typeof COMMITMENT_ONLY_KEYS)[number]

/**
 * Native-only optional scope: omission is preserved for the write-scope policy
 * (see {@link nativeRememberInputSchema}).
 */
const writeScopeField = scopeSchema
  .optional()
  .describe(
    "Scope to file the memory under. Omitted: your write-scope policy decides (default 'personal').",
  )

/**
 * Canonical native remember input (ADR-0011): facts-capable remember PLUS
 * optional sessionRunId and, for a commitment, its explicit deadline and owner.
 * Core's single parse must accept this shape so session provenance does not
 * regress structured fact writes.
 *
 * `scope` carries NO default here (issue #235): an omitted scope must survive
 * the parse so core can apply the tenant's write-scope policy (`off` fills
 * `personal`, `default` the configured scope, `require` rejects). A schema
 * default would make an omitted scope indistinguishable from an explicit
 * `personal`. The base {@link rememberInputSchema} keeps its `personal`
 * default for import and the V1 alias.
 *
 * A `dueAt` or `owner` VALUE on a non-commitment is rejected rather than
 * ignored: a silently dropped deadline would look accepted to the caller. An
 * explicit `dueAt: null` means "no deadline" on every type (the same absent
 * meaning it has on a commitment), so it carries nothing to drop. The issue is
 * reported at the offending key, not at `memoryType`, so an agent reading the
 * validation error sees which argument to remove.
 */
export const nativeRememberInputSchema = rememberWithFactsInputSchema
  .extend({
    scope: writeScopeField,
    sessionRunId: sessionRunIdField,
    dueAt: commitmentDueAtField,
    owner: commitmentOwnerField,
    doneWhen: commitmentDoneWhenField,
  })
  .superRefine(rejectCommitmentOnlyValues)
export type NativeRememberInput = z.infer<typeof nativeRememberInputSchema>

/**
 * `revise` appends a successor and links it to its predecessor with a typed
 * edge — never an in-place content UPDATE (docs/concepts/memory-model.mdx append-and-supersede, hard
 * rule 1). The edge intent is constrained to the supersession family: a revise
 * expresses that the new memory `supersedes` or `updates` the old one. `extends`
 * / `derives` are additive relationships created via the edge-creation contract,
 * not a revision, so they are excluded here.
 */
export const reviseEdgeIntentSchema = z.enum(['supersedes', 'updates'])
export type ReviseEdgeIntent = z.infer<typeof reviseEdgeIntentSchema>

/**
 * `revise` payload: a full successor memory plus the predecessor reference and
 * the edge intent. `predecessorId` is the memory being superseded; the core
 * slice closes its `valid_to` and writes the typed edge in one transaction
 * (docs/concepts/data-model.mdx §5).
 *
 * Filing metadata is INHERITED, not defaulted (issue #222): `scope`, `project`
 * and `tags` carry no default here, so an omitted field means "same as the
 * predecessor" and the db layer copies it. `remember` keeps its literal
 * defaults; a revise that forgot `scope` used to move a `work` memory to
 * `personal` and drop its project while closing the original.
 */
export const reviseInputSchema = rememberInputSchema
  .extend({
    scope: scopeSchema
      .optional()
      .describe('Scope of the successor. Omitted: inherited from the predecessor.'),
    project: projectSchema
      .optional()
      .describe('Project of the successor. Omitted: inherited from the predecessor.'),
    tags: tagsSchema
      .optional()
      .describe('Tags of the successor. Omitted: inherited from the predecessor.'),
    predecessorId: z.uuid(),
    edgeIntent: reviseEdgeIntentSchema.default('supersedes'),
  })
  .strict()
export type ReviseInput = z.infer<typeof reviseInputSchema>

/**
 * Native successor revise: same optional sessionRunId as
 * {@link nativeRememberInputSchema}, plus a commitment successor's `dueAt` and
 * `doneWhen` (issue #662). Unlike remember, `null` keeps its own meaning here:
 * omitted carries the predecessor commitment's value, `null` clears it, a value
 * replaces it. A value on a non-commitment successor is rejected by
 * {@link reviseCommitmentFieldsCheck} on the request unions, not here: this
 * object stays free of refinements so callers can still `.omit()` from it.
 */
export const nativeReviseInputSchema = reviseInputSchema.safeExtend({
  sessionRunId: sessionRunIdField,
  dueAt: factInstantSchema
    .nullable()
    .optional()
    .describe(
      `Commitments only: the successor's deadline, as a UTC ISO-8601 instant ending in Z with at most ${MAX_FACT_WRITE_FRACTION_DIGITS} fractional-second digits. Omitted: the predecessor commitment's deadline is kept. null: no deadline.`,
    ),
  doneWhen: doneWhenSchema
    .nullable()
    .optional()
    .describe(
      `Commitments only: the successor's explicit done-condition, ${DONE_WHEN_FORMS}. Omitted: the predecessor commitment's is kept. null: none.`,
    ),
})

/**
 * The refinement every revise request union applies: a successor's `dueAt` or
 * `doneWhen` VALUE on a non-commitment is rejected; `null` passes on any type.
 * The move and disposition kinds carry neither field, so they pass.
 */
export function reviseCommitmentFieldsCheck(input: object, ctx: z.RefinementCtx): void {
  if (!('memoryType' in input) || typeof input.memoryType !== 'string') return
  rejectCommitmentOnlyValues(input as { memoryType: string }, ctx)
}
export type NativeReviseInput = z.infer<typeof nativeReviseInputSchema>

/**
 * `revise` MOVE disposition (issue #233): change the scope, project and/or tags
 * of an existing memory IN PLACE. No successor, no edge; content, topic,
 * status, `valid_from`, `valid_to` and `recorded_at` are untouched, so a refile
 * neither floods the target project's "recent" section nor breaks `asOf`
 * reads. The change is audited by a `revise` memory event whose payload
 * records the filing before and after. Allowed on superseded and archived rows
 * too: refiling closed history is the driving case. `predecessorId` is the
 * memory being moved (the same field the successor kind uses, so REST can
 * merge the URL id into both). At least one of the three fields is required.
 */
const reviseMoveFields = {
  kind: z.literal('move').describe('Refile in place: no successor, dates and content untouched.'),
  scope: scopeSchema.optional().describe('New scope. Omitted: unchanged.'),
  project: projectSchema
    .optional()
    .describe('New project. Omitted: unchanged. A project can be replaced, not cleared.'),
  tags: tagsSchema
    .optional()
    .describe('New tag list, replacing the old one (order is significant). Omitted: unchanged.'),
}

/**
 * Payload of the `revise` memory event a move writes (issue #233): the filing
 * before and after, plus the session provenance every write event carries.
 * `payload.disposition === 'move'` is what identifies a move among the
 * `revise` events (commitment transitions to `waiting` and imports write that
 * kind too). Tags are user text that account erasure redacts on `memories`
 * but cannot reach in the INSERT-only `memory_events` table, so the payload
 * carries only their count; scope and project are filing labels, not content.
 */
const filingSchema = z
  .object({
    scope: scopeSchema,
    project: projectSchema.nullable(),
    tagCount: z.number().int().min(0),
  })
  .strict()
export const reviseMoveEventPayloadSchema = z
  .object({
    sessionRunId: sessionRunIdSchema.optional(),
    disposition: z.literal('move'),
    from: filingSchema,
    to: filingSchema,
  })
  .strict()
export type ReviseMoveEventPayload = z.infer<typeof reviseMoveEventPayloadSchema>
const MOVE_NEEDS_A_FIELD = 'a move must set at least one of scope, project or tags'
const hasMoveChange = (value: { scope?: unknown; project?: unknown; tags?: unknown }) =>
  value.scope !== undefined || value.project !== undefined || value.tags !== undefined
export const reviseMoveInputSchema = z
  .object({ predecessorId: z.uuid(), ...reviseMoveFields })
  .strict()
  .refine(hasMoveChange, { message: MOVE_NEEDS_A_FIELD })
export type ReviseMoveInput = z.infer<typeof reviseMoveInputSchema>
export const nativeReviseMoveInputSchema = z
  .object({ predecessorId: z.uuid(), ...reviseMoveFields, sessionRunId: sessionRunIdField })
  .strict()
  .refine(hasMoveChange, { message: MOVE_NEEDS_A_FIELD })
/** REST body of a move: `predecessorId` is the URL id, so it is not in the body. */
export const nativeReviseMoveBodySchema = z
  .object({ ...reviseMoveFields, sessionRunId: sessionRunIdField })
  .strict()
  .refine(hasMoveChange, { message: MOVE_NEEDS_A_FIELD })

/**
 * The full `revise` request: a successor write (`reviseInputSchema`, the
 * object every existing caller composes with `.omit()`/`.extend()`, unchanged)
 * or a move. A union under a NEW name rather than a widened object (ADR-0011:
 * unions grow by variant, and the object exports keep their shape for
 * composition): the two kinds share only `predecessorId`, and a successor body
 * carries no `kind`, so every existing payload parses as before.
 */
export const reviseRequestSchema = z.union([reviseMoveInputSchema, reviseInputSchema])
export type ReviseRequest = z.infer<typeof reviseRequestSchema>

/** Native revise request: both kinds accept the optional sessionRunId. */
export const nativeReviseRequestSchema = z
  .union([nativeReviseMoveInputSchema, nativeReviseInputSchema])
  .superRefine(reviseCommitmentFieldsCheck)
export type NativeReviseRequest = z.infer<typeof nativeReviseRequestSchema>

/**
 * Edge-creation input (typed edges: supersedes/updates/extends/derives). The
 * full edge-type set is allowed here, unlike `revise`'s restricted intent.
 *
 * Implied DB CHECKs (already present in migration 0000's `memory_edges`):
 *   - edge_type ∈ EDGE_TYPES
 *   - from_id <> to_id (no self-edge)
 *   - created_by ∈ actor kinds
 * The unique index (user_id, from_id, to_id, edge_type) makes edges idempotent.
 */
export const edgeInputSchema = z
  .object({
    fromId: z.uuid(),
    toId: z.uuid(),
    edgeType: edgeTypeSchema,
    /** Actor class that created the edge (memory_edges.created_by). */
    createdBy: actorKindSchema,
  })
  .strict()
  .refine((edge) => edge.fromId !== edge.toId, {
    message: 'an edge cannot point a memory at itself',
    path: ['toId'],
  })
export type EdgeInput = z.infer<typeof edgeInputSchema>
