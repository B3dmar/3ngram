// SPDX-License-Identifier: Apache-2.0
// Session-control contracts (docs/concepts/session-continuity.mdx).
// One validation boundary: enums and payload shape live HERE. Native write
// table + provenance payload. Native write plumbing lives on
// nativeRememberInputSchema (packages/schema/src/write.ts).
import { z } from 'zod'
import { briefingSelectorV2Schema } from './briefing-bounds.js'
import { isoDateTime } from './iso-datetime.js'
import { actorKindSchema, eventKindSchema } from './memory.js'
import { scopeSchema } from './scope.js'
import { sessionRunIdSchema } from './session-run-id.js'
import { projectSchema } from './write.js'

/** Harness that opened the row. Open vocabulary — new harnesses must not need a migration. */
export const agentNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9-]*$/, 'kebab-case: lowercase alphanumerics and hyphens')
export type AgentName = z.infer<typeof agentNameSchema>

/** Harness conversation id from Stop/SessionStart stdin. */
export const harnessSessionIdSchema = z.string().trim().min(1).max(256)
export type HarnessSessionId = z.infer<typeof harnessSessionIdSchema>

export const agentSessionSourceSchema = z.enum(['startup', 'resume'])
export type AgentSessionSource = z.infer<typeof agentSessionSourceSchema>

export const agentSessionTriageStatusSchema = z.enum([
  'idle',
  'pending',
  'completed',
  'expired',
  'overflowed',
])
export type AgentSessionTriageStatus = z.infer<typeof agentSessionTriageStatusSchema>

/** Lease duration: overnight idle must still count as open. Evaluated on read/write. */
export const SESSION_LEASE_MS = 24 * 60 * 60 * 1000

/**
 * Extra idle the lease-expiry sweep waits BEYOND {@link SESSION_LEASE_MS} before
 * it stamps an implicit `closed_at` (docs/concepts/session-continuity.mdx,
 * "Resurrection": *the closer on implicit close waits a grace after lease expiry
 * so an overnight idle gap can reopen instead of being debriefed mid-conversation*).
 *
 * WHY IT ALSO KEEPS THE DISCRIMINATOR HONEST. `isExplicitClose` identifies a
 * SessionEnd close forever by `closed_at <= last_seen_at + lease`. The sweep
 * stamps `closed_at = now` only for rows where
 * `now > last_seen_at + lease + grace`, so its stamp lands STRICTLY outside that
 * window and the row classifies as an IMPLICIT close — which is what keeps it
 * resurrectable by a later heartbeat or resume. Any grace > 0 preserves that;
 * one hour is chosen because the 24h lease already covers the overnight gap the
 * page names, so the grace only has to debounce the instant of expiry.
 */
export const SESSION_SWEEP_GRACE_MS = 60 * 60 * 1000

/**
 * Rows one sweep pass may close (and enqueue a closer for) per tenant. A bounded
 * batch keeps a backlog from turning one tick into an unbounded scan; the next
 * tick picks up the remainder.
 */
export const MAX_SESSION_SWEEP_BATCH = 100

/**
 * How long a `last_message_excerpt` may survive on a row the closer will never
 * process — the page's "TTL sweep leftovers". An `overflowed` run is terminal
 * and a `completed` run has already been consumed, so their excerpts are dead
 * weight that would otherwise sit in the corpus-adjacent store forever.
 */
export const SESSION_EXCERPT_TTL_MS = 7 * 24 * 60 * 60 * 1000

/**
 * Base backoff after a closer pass FAILS for a row (issue #184): one sweep
 * tick. Below one tick the stamp would already be in the past by the time the
 * next scan runs, so it would gate nothing — the floor is set by the cadence
 * the gate exists to skip, not chosen freely. Seeds the growth curve in
 * `closerBackoffDelayMs` (packages/db/src/session-closer.ts).
 */
export const CLOSER_BACKOFF_BASE_MS = 20 * 60 * 1000

/**
 * Cap on the per-row closer backoff, doubled per consecutive failure
 * (`closerBackoffDelayMs`). Four hours: long enough that a row stuck failing
 * every tick can no longer starve the batch (the worst case shrinks from "every
 * 20 minutes forever" to "at most every 4 hours once mature"), short enough
 * that a cleared cause — the gateway back up, a malformed reply no longer
 * produced — is felt again within the same working day. NEVER unbounded and
 * NEVER permanent: this is a ceiling on the wait, not a limit on retries, so
 * self-healing holds at any failure count.
 */
export const CLOSER_BACKOFF_MAX_MS = 4 * 60 * 60 * 1000

/**
 * Closed native-write payload. JSON keys are spelling-sensitive — the index uses
 * the same spelling — and so is the VALUE: it is compared as `text` by
 * `payload->>'sessionRunId' = $1`, so the id rides the canonical
 * {@link sessionRunIdSchema} rather than a bare `z.uuid()`.
 */
export const sessionProvenancePayloadSchema = z
  .object({
    sessionRunId: sessionRunIdSchema,
  })
  .strict()
export type SessionProvenancePayload = z.infer<typeof sessionProvenancePayloadSchema>

export const briefedMemorySchema = z
  .object({
    id: z.uuid(),
    topic: z.string().trim().min(1).max(256),
    status: z.string().trim().min(1).max(64),
  })
  .strict()
export type BriefedMemory = z.infer<typeof briefedMemorySchema>

/** Upper bound on last_message_excerpt — closer input, not a transcript. */
export const MAX_SESSION_EXCERPT_LENGTH = 4000
/** Per-run ceiling on last_triaged_event_ids and listSessionEvents. */
export const MAX_SESSION_EVENT_IDS = 500
/** Surviving briefing rows stamped after local truncate. */
export const MAX_BRIEFED_MEMORIES = 100

export const agentSessionRowSchema = z
  .object({
    id: z.uuid(),
    agent: agentNameSchema,
    sessionId: harnessSessionIdSchema,
    source: agentSessionSourceSchema,
    project: projectSchema.nullable(),
    scope: scopeSchema.nullable(),
    selector: briefingSelectorV2Schema,
    activationEpoch: z.number().int().positive(),
    triageStatus: agentSessionTriageStatusSchema,
    triageAttemptId: z.uuid().nullable(),
    /**
     * When the current attempt was armed. NULL before the first arm, and after
     * a defensive complete released an attempt unshown (issue #461).
     */
    triageArmedAt: z.date().nullable(),
    lastTriagedEventIds: z.array(z.uuid()).max(MAX_SESSION_EVENT_IDS),
    briefedMemories: z.array(briefedMemorySchema).max(MAX_BRIEFED_MEMORIES),
    lastMessageExcerpt: z.string().max(MAX_SESSION_EXCERPT_LENGTH).nullable(),
    openedAt: z.date(),
    closedAt: z.date().nullable(),
    lastSeenAt: z.date(),
    briefingDeliveredAt: z.date().nullable(),
  })
  .strict()
export type AgentSessionRow = z.infer<typeof agentSessionRowSchema>

// ---------------------------------------------------------------------------
// Hook-facing session lifecycle: open / close / heartbeat
// (docs/concepts/session-continuity.mdx layers 1, 5 and 6).
//
// NATURAL KEY, NOT sessionRunId. Stop and SessionEnd are separate processes
// that hold the harness conversation id and nothing else, and the page forbids
// a local mapping file — so every lifecycle route addresses the row by
// `(agent, sessionId)` with `user_id` coming from the API key. Close also
// carries NO `activation_epoch`: SessionEnd cannot know it, and a stale close is
// transient because the next heartbeat or resume resurrects.
// ---------------------------------------------------------------------------

/**
 * The tenant-scoped address of one session row. `user_id` is NOT part of the
 * wire contract — it comes from the authenticated key, so a body can never name
 * another tenant's row.
 */
export const agentSessionNaturalKeySchema = z
  .object({
    agent: agentNameSchema,
    sessionId: harnessSessionIdSchema,
  })
  .strict()
export type AgentSessionNaturalKey = z.infer<typeof agentSessionNaturalKeySchema>

/**
 * `POST /api/v1/agent-sessions/open`.
 *
 * `briefedMemories` is an INPUT because the hook renders the briefing and then
 * TRUNCATES it locally (`BRIEFING_MAX_TOKENS`), so only the hook knows which
 * rows the agent actually saw. It reports the survivors; the server stamps
 * `briefing_delivered_at` at THIS POST rather than at the briefing GET —
 * otherwise the row would record commitments the agent never read.
 *
 * There is deliberately no `briefingDeliveredAt` input: the stamp is the POST,
 * and a client clock is not a fact the server should persist. Presence of the
 * `briefedMemories` KEY (an empty array included — a briefing that surfaced
 * nothing is still a delivery) is what triggers the stamp.
 *
 * `selector` defaults to the axis-free `all` selector, matching the shipped
 * hook, which omits the briefing axes entirely (`cmd/3ngram-hook/briefing.go`).
 */
export const agentSessionOpenBodySchema = z
  .object({
    agent: agentNameSchema,
    sessionId: harnessSessionIdSchema,
    source: agentSessionSourceSchema,
    // OMITTED, never the literal "unknown" deriveProject returns for an empty
    // cwd — a fake facet on the row would be indistinguishable from a real one.
    project: projectSchema.optional(),
    scope: scopeSchema.optional(),
    selector: briefingSelectorV2Schema.default({ kind: 'all' }),
    briefedMemories: z.array(briefedMemorySchema).max(MAX_BRIEFED_MEMORIES).optional(),
  })
  .strict()
/** The PARSED open input: `selector` is present, the default already applied. */
export type AgentSessionOpenInput = z.infer<typeof agentSessionOpenBodySchema>
/**
 * The open input as a CALLER writes it — `selector` optional, because the schema
 * supplies it. Facades take this at their boundary and parse; only code that has
 * already parsed should take {@link AgentSessionOpenInput}, or a TypeScript
 * caller is forced to hand-write the very default the schema exists to apply.
 */
export type AgentSessionOpenBodyInput = z.input<typeof agentSessionOpenBodySchema>

/**
 * The state `open` resolved to, so the hook can inject the right thing without
 * a second read. `created`/`reopened` are the resolution of `source` against
 * what was already stored; `sessionRunId` is what the agent passes on writes.
 */
export const agentSessionOpenResponseSchema = z
  .object({
    sessionRunId: sessionRunIdSchema,
    activationEpoch: z.number().int().positive(),
    /** Echo of the requested source. The row keeps the source it was inserted with. */
    source: agentSessionSourceSchema,
    /** This call inserted the row. */
    created: z.boolean(),
    /**
     * This call revived a row that was closed OR past its lease, and advanced
     * `activation_epoch`. Implicit close is evaluated on read and write, not
     * only after a sweeper has stamped `closed_at`, so a lease-expired row with
     * `closed_at` still null reopens too.
     */
    reopened: z.boolean(),
    openedAt: isoDateTime(),
    lastSeenAt: isoDateTime(),
    briefingDeliveredAt: isoDateTime().nullable(),
  })
  .strict()
export type AgentSessionOpenResponse = z.infer<typeof agentSessionOpenResponseSchema>

/** `POST /api/v1/agent-sessions/close` — natural key only, no epoch. */
export const agentSessionCloseBodySchema = agentSessionNaturalKeySchema
export type AgentSessionCloseInput = z.infer<typeof agentSessionCloseBodySchema>

/**
 * Idempotent close receipt. `closedAt` is the FIRST close's timestamp on a
 * repeat call: re-stamping it would move the row past the
 * `closed_at <= last_seen_at + lease` window that tells an explicit SessionEnd
 * apart from a sweeper's implicit close, forever.
 */
export const agentSessionCloseResponseSchema = z
  .object({
    sessionRunId: sessionRunIdSchema,
    activationEpoch: z.number().int().positive(),
    closedAt: isoDateTime(),
    alreadyClosed: z.boolean(),
  })
  .strict()
export type AgentSessionCloseResponse = z.infer<typeof agentSessionCloseResponseSchema>

/**
 * `POST /api/v1/agent-sessions/heartbeat` — lease refresh by natural key.
 *
 * `lastMessageExcerpt` is DEPRECATED (closer deprecation step 2,
 * docs/concepts/session-continuity.mdx). The hook no longer sends it and the
 * server ignores it. The body stays `.strict()`, so the key is still ACCEPTED,
 * unbounded and unread, for hooks installed before step 2 that keep sending it:
 * rejecting it would turn their lease refresh into a 400. Step 3 removes it.
 */
export const agentSessionHeartbeatBodySchema = z
  .object({
    agent: agentNameSchema,
    sessionId: harnessSessionIdSchema,
    /** @deprecated Accepted and ignored; see above. */
    lastMessageExcerpt: z
      .string()
      .optional()
      .describe('Deprecated: accepted and ignored. The Stop hook no longer sends it.'),
  })
  .strict()
export type AgentSessionHeartbeatInput = z.infer<typeof agentSessionHeartbeatBodySchema>

/**
 * Heartbeat receipt. `resurrected` is true when the refresh reopened a row that
 * was closed or past its lease — the epoch advanced, so a closer claim fenced
 * at the previous epoch is now a no-op.
 */
export const agentSessionHeartbeatResponseSchema = z
  .object({
    sessionRunId: sessionRunIdSchema,
    activationEpoch: z.number().int().positive(),
    lastSeenAt: isoDateTime(),
    resurrected: z.boolean(),
  })
  .strict()
export type AgentSessionHeartbeatResponse = z.infer<typeof agentSessionHeartbeatResponseSchema>

// ---------------------------------------------------------------------------
// POST /api/v1/agent-sessions/triage/begin | .../complete — the Stop-nudge
// handshake (docs/concepts/session-continuity.mdx layer 4, "Pending vs
// complete" and "Debounce"). Issue #166 step 7a: the SERVER half. The hook that
// calls these and decides whether to inject is step 7b.
//
// NATURAL KEY, like every other hook route: Stop is a separate process that
// holds the harness conversation id and nothing else. It carries no
// `sessionRunId` and no `activation_epoch`, and must not persist either in a
// local mapping file.
//
// THE SERVER DECIDES, THE HOOK OBEYS. `begin` evaluates eligibility AND the
// debounce and answers `armed` — the hook injects the debrief only when armed.
// Putting the decision here is what keeps the rule identical across harnesses,
// the same reason 3ngram owns the debrief words and the hook only owns the
// trigger.
// ---------------------------------------------------------------------------

/**
 * Upper bound on the hook's turn-count hint. Generous — it is a sanity bound on
 * a number the hook counts out of harness stdin, not a product limit.
 */
export const MAX_TRIAGE_TURN_COUNT = 100_000

/**
 * `POST /api/v1/agent-sessions/triage/begin`.
 *
 * `turnCount` is a HINT, and the only debounce input the server cannot observe
 * for itself: the harness's turn count is in the Stop payload the hook reads,
 * and nothing in `agent_sessions` counts turns. The other two inputs the page
 * names — elapsed time and a non-triage provenance event — are both server-side
 * facts (`opened_at`, and the run's events via the expression index), so a hook
 * that omits the hint can still arm on either of those. The CONDITION is not
 * optional; which of the three satisfies it is.
 *
 * It is deliberately NOT persisted. A client-reported counter is evidence for
 * one decision, not a fact about the row, and storing it would invite a second
 * source of truth for session substance.
 */
/**
 * `stopHookActive` is the harness's own "a previous Stop already blocked this
 * turn" flag, forwarded verbatim from the Stop payload. It is a HINT about which
 * delivery this is, not a permission: the hook cannot inject on such a Stop
 * (the page forbids it), so the only thing the server does with it is EXEMPT the
 * attempt-age guard, because a finalize-only delivery is by construction the
 * continuation of an attempt this harness already blocked on — not a sibling
 * racing the delivery that armed it. Absent reads as `false`, which is the
 * guarded path, so an older hook that never sends it is never worse off.
 */
export const agentSessionTriageBeginBodySchema = z
  .object({
    agent: agentNameSchema,
    sessionId: harnessSessionIdSchema,
    turnCount: z.number().int().min(0).max(MAX_TRIAGE_TURN_COUNT).optional(),
    stopHookActive: z.boolean().optional(),
  })
  .strict()
export type AgentSessionTriageBeginInput = z.infer<typeof agentSessionTriageBeginBodySchema>

/**
 * Why `begin` did not arm. Content-free, stable, and safe to log or metric.
 *
 * | reason          | meaning                                                               |
 * |-----------------|-----------------------------------------------------------------------|
 * | `not-live`      | the row is closed or past its lease — a nudge needs a live session    |
 * | `terminal`      | `overflowed`: the run passed the per-run event ceiling, forever       |
 * | `pending`       | an attempt is already outstanding; `attemptId` names it               |
 * | `pending-fresh` | an attempt is outstanding but too YOUNG to finalize; no `attemptId`   |
 * | `no-signal`     | `completed`/`expired` with no untriaged provenance event to re-arm on |
 * | `cooldown`      | eligible, but the run's last shown nudge armed under the cooldown ago |
 * | `debounce`      | eligible, but the session has no substance yet                        |
 * | `overflowed`    | this call FOUND the run past the ceiling and stamped it terminal      |
 *
 * `pending` is not an error and not a re-arm: the page says a later ordinary
 * Stop that finds `pending` "applies the same complete-or-expire rule and does
 * not inject again", so the response hands back the existing `attemptId` and
 * leaves `armed` false. That is what makes `begin` idempotent without ever
 * double-injecting.
 *
 * `pending-fresh` IS THAT SAME STATE, AGE-GUARDED (issue #188). Two Stop
 * processes handling ONE Stop concurrently — a duplicate registration of `stop`
 * and its `heartbeat` alias — let the sibling read the arming process's attempt
 * as `pending` and finalize it while the arming process is still fetching the
 * words; that continuation's writes then land outside the stamped watermark and
 * a later Stop nudges a second time for one turn's work. A sibling's attempt is
 * MILLISECONDS old; a genuine later ordinary Stop is a whole model turn later,
 * so the server declines with `pending-fresh` and withholds the `attemptId`
 * below the age floor. Withholding is the whole mechanism: `attemptId` on a
 * decline is the CAPABILITY to finalize, and the hook holds no threshold of its
 * own.
 *
 * `cooldown` BOUNDS THE NAG, NOT THE DEBRIEF. Without it a run that keeps
 * writing re-arms on every turn that produced provenance, so a long agentic
 * session is asked to debrief after nearly every turn. The cooldown is measured
 * from the run's last ARMED attempt, and the declined signal stays untriaged: the
 * first Stop after the cooldown arms on it, and the closer still sees it if the
 * session ends first.
 */
export const triageDeclineReasonSchema = z.enum([
  'not-live',
  'terminal',
  'pending',
  'pending-fresh',
  'no-signal',
  'cooldown',
  'debounce',
  'overflowed',
])
export type TriageDeclineReason = z.infer<typeof triageDeclineReasonSchema>

/**
 * The arm-or-decline verdict.
 *
 * `attemptId` is present when this call ARMED an attempt, and also on the
 * `pending` decline, where it names the attempt already in flight — the hook
 * needs it to finalize rather than re-inject. It is absent on every other
 * decline, `pending-fresh` included: there is no attempt to finish, or none
 * this caller may finish yet.
 *
 * `triageStatus` is the row's state AFTER the call, so a decline is diagnosable
 * from the response alone without a second read.
 */
export const agentSessionTriageBeginResponseSchema = z
  .object({
    sessionRunId: sessionRunIdSchema,
    armed: z.boolean(),
    attemptId: z.uuid().optional(),
    triageStatus: agentSessionTriageStatusSchema,
    reason: triageDeclineReasonSchema.optional(),
  })
  .strict()
export type AgentSessionTriageBeginResponse = z.infer<typeof agentSessionTriageBeginResponseSchema>

/**
 * `POST /api/v1/agent-sessions/triage/complete`.
 *
 * `attemptId` is REQUIRED and is the fence. A crashed hook, a duplicate
 * delivery, or a second Stop can all deliver a complete for an attempt that is
 * no longer current — most sharply when the session died mid-handshake and the
 * closer re-claimed the row with an attempt id of its own. Stamping under an
 * attempt-id predicate is what stops that late call clobbering the newer
 * attempt's verdict.
 *
 * `defensive: true` declares that NO debrief was displayed for this attempt —
 * the hook armed it but did not inject (a finalize-only Stop whose `begin`
 * armed instead of declining `pending`, or a prompt fetch that failed). The
 * outcome is then `expired` whatever was written since begin, and the watermark
 * stays at the begin stamp, so a write that committed between begin and this
 * call stays untriaged and closer-eligible instead of being claimed as covered
 * by a debrief nobody saw (issue #189). It also clears `triage_armed_at`, so the
 * unshown nudge starts no re-arm cooldown (issue #461). Optional and additive: omitted is
 * today's complete. Strict like the rest of the body, so a server older than the
 * field 400s it — the hook sends it only when true and falls back on a 400.
 */
export const agentSessionTriageCompleteBodySchema = z
  .object({
    agent: agentNameSchema,
    sessionId: harnessSessionIdSchema,
    attemptId: z.uuid(),
    defensive: z.boolean().optional(),
  })
  .strict()
export type AgentSessionTriageCompleteInput = z.infer<typeof agentSessionTriageCompleteBodySchema>

/** The terminal statuses one completed handshake can land on. `idle`/`pending` are not outcomes. */
export const triageOutcomeStatusSchema = z.enum(['completed', 'expired', 'overflowed'])
export type TriageOutcomeStatus = z.infer<typeof triageOutcomeStatusSchema>

/**
 * Per-row bound on `triage_attempt_log`. Appends past it drop the OLDEST entry;
 * `triage_attempt_count` keeps the true total, so a reader can tell a trimmed
 * log from a complete one. Fifty is far past any non-pathological run: every
 * re-arm needs a provenance event outside the watermark, and the per-run event
 * ceiling ({@link MAX_SESSION_EVENT_IDS}) terminates a run long before its
 * attempts could matter at this scale.
 */
export const MAX_TRIAGE_ATTEMPT_LOG = 50

/**
 * One INTERACTIVE nudge attempt, as `triage_attempt_log` records it
 * (issue #203). Appended when `begin` arms; the `complete` that finishes the
 * attempt stamps `finalizedAt` AND `outcome` together. An OPEN entry (neither
 * field) is an attempt nothing ever finalized: still in flight while the row
 * is `pending`, abandoned otherwise (the session died mid-handshake, or the
 * closer took the row over — the closer's own claims are deliberately not
 * logged here, because the log measures the Stop nudge, not the background
 * worker).
 *
 * A UNION, not two independent optionals: the write path only ever produces
 * the two variants below, and a half-finalized entry (an outcome with no
 * instant, or the reverse) is unclassifiable to a validation reader — so the
 * boundary refuses to represent it rather than trusting every consumer to.
 *
 * Timestamps are ISO strings because the entries live in a jsonb column; ids
 * and instants only — no memory content rides here.
 */
const triageAttemptArmedShape = {
  attemptId: z.uuid(),
  armedAt: isoDateTime(),
}
export const triageAttemptLogEntrySchema = z.union([
  z
    .object({
      ...triageAttemptArmedShape,
      finalizedAt: isoDateTime(),
      outcome: triageOutcomeStatusSchema,
    })
    .strict(),
  z.object(triageAttemptArmedShape).strict(),
])
export type TriageAttemptLogEntry = z.infer<typeof triageAttemptLogEntrySchema>

/**
 * The absorb receipt. COUNTS ONLY — the event ids themselves are audit-log
 * identifiers for memories this run wrote, and the hook has no use for them
 * (hard rule 6 keeps the response to ids and counts; here it is only counts).
 *
 * `eventCount` is the size of the CUMULATIVE watermark this call stamped — every
 * event id visible for the run, not the since-begin slice. `sinceBeginCount` is
 * the zero-write check: `0` is exactly why an outcome is `expired` rather than
 * `completed`.
 *
 * A `defensive` complete stamps no new watermark: `eventCount` is then the begin
 * stamp it left in place, and `sinceBeginCount` still reports what arrived since
 * begin — writes the outcome deliberately did NOT absorb, which is why it can be
 * non-zero on an `expired` outcome.
 */
export const agentSessionTriageCompleteResponseSchema = z
  .object({
    sessionRunId: sessionRunIdSchema,
    triageStatus: triageOutcomeStatusSchema,
    eventCount: z.number().int().min(0).max(MAX_SESSION_EVENT_IDS),
    sinceBeginCount: z.number().int().min(0).max(MAX_SESSION_EVENT_IDS),
    truncated: z.boolean(),
  })
  .strict()
export type AgentSessionTriageCompleteResponse = z.infer<
  typeof agentSessionTriageCompleteResponseSchema
>

// ---------------------------------------------------------------------------
// GET /api/v1/prompts/debrief — the MCP debrief registrar over REST
// ---------------------------------------------------------------------------

/**
 * Query contract for the REST debrief render.
 *
 * `agent` + `sessionId` are the natural key of the run whose `briefed_memories`
 * get inlined as the id -> topic/status mapping. They are individually optional
 * but move TOGETHER: half a natural key names no row, and silently rendering
 * without the mapping would hand the model "resolve what you completed" with no
 * ids — the exact failure the mapping exists to fix.
 *
 * Parsed from `req.query` WHOLE, so `.strict()` sees a misspelled key and 400s
 * instead of rendering a prompt that quietly ignored it (the same rule the
 * session-events query rides).
 */
export const debriefPromptQuerySchema = z
  .object({
    scope: scopeSchema.optional(),
    project: projectSchema.optional(),
    agent: agentNameSchema.optional(),
    sessionId: harnessSessionIdSchema.optional(),
  })
  .strict()
  .refine((q) => (q.agent === undefined) === (q.sessionId === undefined), {
    error: 'agent and sessionId must be supplied together (the run natural key)',
    path: ['sessionId'],
  })
export type DebriefPromptQueryInput = z.infer<typeof debriefPromptQuerySchema>

/**
 * The rendered prompt. One bounded string the hook injects verbatim as a Stop
 * continuation `reason`; no tenant data rides beside it.
 */
export const debriefPromptResponseSchema = z.object({ prompt: z.string().min(1) }).strict()
export type DebriefPromptResponse = z.infer<typeof debriefPromptResponseSchema>

// ---------------------------------------------------------------------------
// GET /api/v1/agent-sessions/:sessionRunId/events — typed provenance read
// ---------------------------------------------------------------------------

/** Hard per-call page size. The per-run ceiling is MAX_SESSION_EVENT_IDS. */
export const MAX_SESSION_EVENTS_LIMIT = 100
export const DEFAULT_SESSION_EVENTS_LIMIT = 50

/**
 * Query contract for the typed provenance read.
 *
 * `cursor` is the `id` of the last item of the previous page, echoed back
 * verbatim. It is NOT base64-wrapped: unlike the search cursor
 * (packages/schema/src/cursor.ts) there is no frozen ordering, no query
 * fingerprint and no scores to hide — the value is already published as
 * `items[].id` in the same response, so wrapping it would buy opacity the
 * response gives away anyway. Keyset on uuidv7 `id` over an append-only log
 * cannot duplicate or skip, so the token needs no drift guard. It needs no
 * case-canonicalization either, unlike `sessionRunId`: the cursor is compared
 * against `memory_events.id`, a `uuid` COLUMN, so Postgres parses either
 * spelling to the same value (see session-run-id.ts).
 *
 * `limit` COERCES because the whole `req.query` object is handed to this schema
 * unmodified — the route must not hand-pick `{ cursor, limit }` into a fresh
 * object, or `.strict()` never sees a misspelled key like `?cursro=` and the
 * request silently succeeds as page 1. Query values arrive as strings (and as
 * an ARRAY when a param is repeated, `?limit=1&limit=2`), which coercion turns
 * into NaN and the int/min/max checks then reject.
 */
export const sessionEventsQuerySchema = z
  .object({
    cursor: z.uuid().optional(),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(MAX_SESSION_EVENTS_LIMIT)
      .default(DEFAULT_SESSION_EVENTS_LIMIT),
  })
  .strict()
export type SessionEventsQueryInput = z.infer<typeof sessionEventsQuerySchema>

/**
 * One provenance event for a run. This is the NARROWING of the history rule
 * (packages/schema/src/rest.ts: never raw payload values or arbitrary payload
 * keys): exactly one payload key, `sessionRunId`, is projected — read with a
 * jsonb operator and parsed through {@link sessionProvenancePayloadSchema},
 * never `payload` as a blob. No memory content, topic, or tags.
 */
export const sessionEventSchema = z
  .object({
    id: z.uuid(),
    memoryId: z.uuid(),
    eventKind: eventKindSchema,
    actorKind: actorKindSchema,
    sessionRunId: sessionRunIdSchema,
    createdAt: isoDateTime(),
  })
  .strict()
export type SessionEvent = z.infer<typeof sessionEventSchema>

/**
 * One page of a run's provenance events, in uuidv7 `id` order.
 *
 * `nextCursor` is present exactly when another page exists WITHIN the per-run
 * ceiling. `truncated` is the separate, terminal signal that the run holds more
 * than {@link MAX_SESSION_EVENT_IDS} events at all — the closer must not
 * re-claim such a run (it is `overflowed`), so the two flags are not
 * interchangeable and a truncated run's last page still carries no cursor.
 */
export const sessionEventsResponseSchema = z
  .object({
    items: z.array(sessionEventSchema).max(MAX_SESSION_EVENTS_LIMIT),
    nextCursor: z.uuid().optional(),
    truncated: z.boolean(),
  })
  .strict()
export type SessionEventsResponse = z.infer<typeof sessionEventsResponseSchema>

// ---------------------------------------------------------------------------
// GET /api/v1/agent-sessions/:sessionRunId — the bookkeeping-row read
// GET /api/v1/agent-sessions/:sessionRunId/triage-attempts — the nudge history
// (issue #203: the #166 validation phase needs `briefed_memories` to score
// closer commitment recall, and attempt outcomes to score nudge ignore-rate;
// neither was readable from the REST surface).
// ---------------------------------------------------------------------------

/**
 * The bookkeeping row for one run, addressed by `sessionRunId` — read-only and
 * tenant-scoped like the events read beside it. Everything here is bookkeeping
 * the tenant's own hook wrote at open time plus the row's lifecycle state;
 * `last_message_excerpt` and the watermark ids are deliberately NOT projected —
 * the excerpt is user/assistant content with exactly one consumer (the closer),
 * and the audit driver reads the run's events through the events endpoint.
 *
 * `briefedMemories` is the CURRENT activation's delivery, not a per-activation
 * history: a reopening `startup` restamps it (and `briefingDeliveredAt`) while
 * the events endpoint keeps every event of every activation under the one
 * `sessionRunId`. A reader computing per-briefing metrics (closer commitment
 * recall) over a reopened run must therefore scope the run's events to
 * `createdAt >= briefingDeliveredAt` — the stamp dates exactly the snapshot
 * this response carries, and the closer's epoch fences keep a prior
 * activation's resolves from landing after the restamp. The row stores one
 * snapshot by shipped contract (the concept page's layer 1); this endpoint
 * mirrors it rather than growing a second history store.
 */
export const agentSessionRunResponseSchema = z
  .object({
    sessionRunId: sessionRunIdSchema,
    agent: agentNameSchema,
    sessionId: harnessSessionIdSchema,
    source: agentSessionSourceSchema,
    project: projectSchema.nullable(),
    scope: scopeSchema.nullable(),
    selector: briefingSelectorV2Schema,
    activationEpoch: z.number().int().positive(),
    triageStatus: agentSessionTriageStatusSchema,
    openedAt: isoDateTime(),
    closedAt: isoDateTime().nullable(),
    lastSeenAt: isoDateTime(),
    briefingDeliveredAt: isoDateTime().nullable(),
    briefedMemories: z.array(briefedMemorySchema).max(MAX_BRIEFED_MEMORIES),
  })
  .strict()
export type AgentSessionRunResponse = z.infer<typeof agentSessionRunResponseSchema>

/**
 * One run's interactive nudge attempts, oldest first. `count` is the true
 * attempt total the row knows of; `truncated` is `count > items.length`, and
 * it announces EVERY incomplete history rather than only a cap trim: the log
 * keeps the newest {@link MAX_TRIAGE_ATTEMPT_LOG} entries, and migration 0037
 * seeds `count` without an entry for a legacy pending attempt whose arm time
 * predates `triage_armed_at` — either way the reader learns the list is not
 * the whole denominator instead of silently under-counting an ignore rate.
 */
export const sessionTriageAttemptsResponseSchema = z
  .object({
    sessionRunId: sessionRunIdSchema,
    items: z.array(triageAttemptLogEntrySchema).max(MAX_TRIAGE_ATTEMPT_LOG),
    count: z.number().int().min(0),
    truncated: z.boolean(),
  })
  .strict()
export type SessionTriageAttemptsResponse = z.infer<typeof sessionTriageAttemptsResponseSchema>

// ---------------------------------------------------------------------------
// Closer v1 — the model's verdict (docs/concepts/session-continuity.mdx layer 5)
// ---------------------------------------------------------------------------

/**
 * What the closer's single LLM pass is allowed to say: which of the commitments
 * the run was BRIEFED on the work completed. Nothing else — v1 is resolve-only,
 * so there is no field here a model could use to mint a memory, revise one, or
 * name an id it was not shown.
 *
 * `.strict()` plus `z.uuid()` is only the syntactic half. The semantic half —
 * every returned id must be a member of the briefed set — cannot live in a
 * static schema because the set is per-run; the closer intersects against it
 * (packages/core/src/admin/session-closer.ts). Both halves are load-bearing.
 * RLS already stops a hallucinated id reaching another tenant, so the risk the
 * intersection covers is the id that IS this tenant's: a commitment no briefing
 * ever showed this run, resolved on the strength of a guess. That is precisely
 * the spurious write the validation bar measures at near-zero.
 */
export const closerVerdictSchema = z
  .object({
    completed: z.array(z.uuid()).max(MAX_BRIEFED_MEMORIES),
  })
  .strict()
export type CloserVerdict = z.infer<typeof closerVerdictSchema>

/**
 * The queue payload naming one run for one closer pass.
 *
 * It lives HERE rather than in the worker because it re-states constraints the
 * boundary already owns — a tenant id, a `sessionRunId`, and the
 * `activation_epoch` the row's own schema pins as a positive integer. A second
 * copy in `apps/worker` would be a second validation boundary for the same
 * facts, free to drift from this one (hard rule 2).
 *
 * A queue is a durable, cross-version input surface: a payload enqueued by the
 * previous deploy is parsed by the next one. `.strict()` so a renamed field is a
 * loud failure rather than an `undefined` tenant reaching `withTenant`.
 */
export const sessionCloserJobDataSchema = z
  .object({
    userId: z.uuid(),
    sessionRunId: sessionRunIdSchema,
    activationEpoch: z.number().int().positive(),
  })
  .strict()
export type SessionCloserJobData = z.infer<typeof sessionCloserJobDataSchema>

/**
 * The deterministic BullMQ job id for one run at one epoch.
 *
 * NO COLONS, and that is a hard constraint rather than a style choice. BullMQ 5
 * rejects a custom job id containing `:` unless it splits into exactly three
 * segments — a deliberate backwards-compatibility carve-out for the
 * `name:id:millis` shape of legacy REPEATABLE job ids, carrying an in-source
 * TODO to become a blanket `includes(':')` rejection at the next breaking
 * change (bullmq 5.78.0, classes/job.js). A three-segment colon id would pass
 * today by coincidence, on the one branch that exists to grandfather a
 * different feature. A dot-separated id needs no carve-out.
 *
 * Keyed on the EPOCH as well as the run: a genuine resurrection must be a
 * genuinely new job, not a duplicate deduplicated away.
 */
export function sessionCloserJobId(data: SessionCloserJobData): string {
  return `session-closer.${data.sessionRunId}.${data.activationEpoch}`
}
