// SPDX-License-Identifier: Apache-2.0
// Memory domain (docs/concepts/memory-model.mdx, docs/concepts/data-model.mdx). Every table here is user-owned:
// explicit user_id, RLS with the NULLIF guard, composite tenant-qualified FKs
// so cross-tenant references are unrepresentable, user_id-leading indexes.

import {
  actorKindSchema,
  commitmentStatusSchema,
  type EvidenceDoneState,
  edgeTypeSchema,
  eventKindSchema,
  evidenceDoneStateSchema,
  factBasisSchema,
  MAX_DONE_WHEN_LENGTH,
  MAX_RESOLUTION_REASON_LENGTH,
  memoryStatusSchema,
  memoryTypeSchema,
  PROBABILITY_BOUNDS,
  proposalStatusSchema,
  RESOLUTION_PROPOSAL_FIELDS_BY_SOURCE,
  RETENTION_ACTIONS_WITH_RELATED,
  type ResolutionProposalSource,
  resolutionProposalSourceSchema,
  retentionActionSchema,
  retentionProposalStatusSchema,
} from '@3ngram/schema'
import { sql } from 'drizzle-orm'
import {
  check,
  doublePrecision,
  foreignKey,
  index,
  jsonb,
  pgTable,
  real,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  vector,
} from 'drizzle-orm/pg-core'
import { agentSessions } from './agent-sessions.js'
import {
  charLengthCheckSql,
  enumCheckSql,
  modeNullableValueCheckSql,
  tenantPolicy,
} from './helpers.js'
import { users } from './identity.js'

const uuidv7 = () => sql`uuidv7()`

export const memories = pgTable(
  'memories',
  {
    id: uuid('id').primaryKey().default(uuidv7()),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    memoryType: text('memory_type').notNull(),
    topic: text('topic').notNull(),
    content: text('content').notNull(),
    scope: text('scope').notNull().default('personal'),
    project: text('project'),
    status: text('status').notNull().default('active'),
    // Free-form categorisation tags (2026-06-05 decision). jsonb,
    // not text[] or a join table: repo precedent stores string lists as jsonb
    // (scopes.aliases, oauth_clients.redirect_uris), and append-and-supersede
    // (docs/concepts/memory-model.mdx) makes a normalised join table's mutation wins unreachable —
    // tags are written exactly once, atomically with the memory. The single
    // Zod boundary (rememberInputSchema: <=32 tags x <=64 chars) covers
    // jsonb's DB-side typelessness. Tags stay OUT of the FTS tsvector (0006).
    tags: jsonb('tags').notNull().default([]).$type<string[]>(),
    embedding: vector('embedding', { dimensions: 1536 }),
    contentHash: text('content_hash').notNull(),
    validFrom: timestamp('valid_from', { withTimezone: true }).notNull().defaultNow(),
    validTo: timestamp('valid_to', { withTimezone: true }),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    // Review stamp (issue #218): set by the revise reaffirm disposition when a
    // stale candidate was reviewed and is still valid. NULL until first
    // reviewed. Deliberately NOT updated_at: a review changes nothing about the
    // row, and it never touches content, topic, recorded_at or valid time.
    // Stale candidates key on GREATEST(updated_at, last_reviewed_at).
    lastReviewedAt: timestamp('last_reviewed_at', { withTimezone: true }),
    // FTS leg (migration 0006): a GENERATED STORED tsvector over
    // topic + content (english) with a GIN index lives in the DB but is
    // intentionally NOT modeled here. drizzle-kit cannot express a generated
    // tsvector column, and Drizzle has no first-class tsvector type; the
    // column is DB-maintained and read-only, queried via raw SQL in
    // src/search.ts. Keeping it out of the snapshot prevents generator drift.
  },
  (t) => [
    // FK target for composite tenant-qualified references — must be a UNIQUE
    // CONSTRAINT (not index): FKs require it, and it must exist in CREATE TABLE
    unique('memories_tenant_id_uq').on(t.userId, t.id),
    index('memories_type_idx').on(t.userId, t.memoryType),
    index('memories_scope_idx').on(t.userId, t.scope, t.status),
    // Partial UNIQUE backstop for the in-transaction duplicate guard
    // (writeMemory). The predicate MIRRORS the guard exactly (active row ==
    // valid_to IS NULL) so two concurrent identical remember() calls cannot
    // both pass the SELECT and both INSERT under READ COMMITTED — the second
    // INSERT now violates the constraint and surfaces DuplicateMemoryError.
    // Partial (not full) UNIQUE preserves append-and-supersede (docs/concepts/memory-model.mdx): a
    // re-asserted memory may follow a superseded one (valid_to set), so only
    // the LIVE row per (user_id, content_hash) is constrained. Still serves
    // idempotent-backfill detection — it indexes the same columns.
    uniqueIndex('memories_hash_idx').on(t.userId, t.contentHash).where(sql`${t.validTo} IS NULL`),
    // Containment-query index for tag filtering (`tags @> '["x"]'`). jsonb_path_ops
    // is the narrower, faster operator class for @> at the cost of dropping key-exists
    // (?) support we do not need — tags are values, never keys.
    index('memories_tags_idx').using('gin', t.tags.op('jsonb_path_ops')),
    index('memories_embedding_idx').using('hnsw', t.embedding.op('vector_cosine_ops')),
    // Recency-ordered reads: listMemories and briefing liveMemoriesByType
    // both scan a tenant's rows ORDER BY recorded_at DESC. The index column ordering
    // must match the query's ORDER BY *including NULLS placement*, or the planner falls
    // back to Seq Scan + Sort. `DESC` defaults to NULLS LAST in an index but NULLS FIRST
    // in an ORDER BY, so the NULLS FIRST is explicit here to align the two (recorded_at
    // is NOT NULL, so this is a planner-matching concern, not a data one). id is the
    // stable tiebreaker both call sites use; the briefing's ASC-id variant matches
    // directly, the dashboard's DESC-id variant still uses the index for the leading
    // recorded_at ordering and only re-sorts within equal-timestamp ties.
    index('memories_recorded_at_idx').on(t.userId, t.recordedAt.desc().nullsFirst(), t.id),
    check('memories_type_check', enumCheckSql(t.memoryType, memoryTypeSchema.options)),
    check('memories_status_check', enumCheckSql(t.status, memoryStatusSchema.options)),
    check('memories_validity_check', sql`${t.validTo} IS NULL OR ${t.validFrom} <= ${t.validTo}`),
    tenantPolicy(),
  ],
)

export const memoryEdges = pgTable(
  'memory_edges',
  {
    id: uuid('id').primaryKey().default(uuidv7()),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    fromId: uuid('from_id').notNull(),
    toId: uuid('to_id').notNull(),
    edgeType: text('edge_type').notNull(),
    createdBy: text('created_by').notNull(),
    sourceConsolidationProposalId: uuid('source_consolidation_proposal_id'),
    sourceRetentionProposalId: uuid('source_retention_proposal_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // cross-tenant edges are UNREPRESENTABLE: both endpoints must share user_id
    foreignKey({
      name: 'memory_edges_from_fk',
      columns: [t.userId, t.fromId],
      foreignColumns: [memories.userId, memories.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'memory_edges_to_fk',
      columns: [t.userId, t.toId],
      foreignColumns: [memories.userId, memories.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'memory_edges_consolidation_proposal_fk',
      columns: [t.userId, t.sourceConsolidationProposalId],
      foreignColumns: [consolidationProposals.userId, consolidationProposals.id],
    }),
    foreignKey({
      name: 'memory_edges_retention_proposal_fk',
      columns: [t.userId, t.sourceRetentionProposalId],
      foreignColumns: [retentionProposals.userId, retentionProposals.id],
    }),
    index('memory_edges_consolidation_proposal_idx').on(t.userId, t.sourceConsolidationProposalId),
    index('memory_edges_retention_proposal_idx').on(t.userId, t.sourceRetentionProposalId),
    check(
      'memory_edges_one_producer_check',
      sql`${t.sourceConsolidationProposalId} IS NULL OR ${t.sourceRetentionProposalId} IS NULL`,
    ),
    uniqueIndex('memory_edges_unique_idx').on(t.userId, t.fromId, t.toId, t.edgeType),
    // Target-side lookups (issue #240): "which edges point AT this memory" —
    // search's supersededExists, get_memories' supersededBy and REST history's
    // direct relationships all filter by (user_id, to_id[, edge_type]), which the
    // unique index above (from_id-leading) cannot serve beyond the user_id prefix.
    index('memory_edges_target_idx').on(t.userId, t.toId, t.edgeType),
    check('memory_edges_no_self_check', sql`${t.fromId} <> ${t.toId}`),
    check('memory_edges_type_check', enumCheckSql(t.edgeType, edgeTypeSchema.options)),
    check('memory_edges_actor_check', enumCheckSql(t.createdBy, actorKindSchema.options)),
    tenantPolicy(),
  ],
)

// Append-only audit trail — INSERT-only grant for the runtime role (provision-roles.sql).
export const memoryEvents = pgTable(
  'memory_events',
  {
    id: uuid('id').primaryKey().default(uuidv7()),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    memoryId: uuid('memory_id').notNull(),
    eventKind: text('event_kind').notNull(),
    actorKind: text('actor_kind').notNull(),
    payload: jsonb('payload'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'memory_events_memory_fk',
      columns: [t.userId, t.memoryId],
      foreignColumns: [memories.userId, memories.id],
    }).onDelete('cascade'),
    index('memory_events_memory_idx').on(t.userId, t.memoryId, t.createdAt),
    // Producer lookup follows a moved commitment's event wherever it landed.
    index('memory_events_producer_idx')
      .on(
        t.userId,
        sql`(${t.payload}->>'proposalKind')`,
        sql`lower(${t.payload}->>'proposalId')`,
        t.createdAt,
        t.id,
      )
      .where(sql`${t.actorKind} <> 'importer' AND ${t.payload}->>'proposalId' IS NOT NULL`),
    // Session provenance lookup (docs/concepts/session-continuity.mdx). JSON key
    // spelling matches sessionProvenancePayloadSchema.sessionRunId. Tails on id
    // because listSessionEvents keysets on uuidv7 id, not created_at.
    index('memory_events_session_idx')
      .on(t.userId, sql`(${t.payload}->>'sessionRunId')`, t.id)
      .where(sql`${t.payload}->>'sessionRunId' IS NOT NULL`),
    check('memory_events_kind_check', enumCheckSql(t.eventKind, eventKindSchema.options)),
    check('memory_events_actor_check', enumCheckSql(t.actorKind, actorKindSchema.options)),
    tenantPolicy(),
  ],
)

// Commitments are their own entity with an explicit FSM (fixes a modeling tangle).
// Transition legality is enforced by a trigger generated from
// COMMITMENT_TRANSITIONS — see migrations + test/transitions.test.ts.
export const commitments = pgTable(
  'commitments',
  {
    id: uuid('id').primaryKey().default(uuidv7()),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    memoryId: uuid('memory_id').notNull(),
    status: text('status').notNull().default('open'),
    owner: text('owner'),
    dueAt: timestamp('due_at', { withTimezone: true }),
    recurrence: jsonb('recurrence'),
    nextSurfacingAt: timestamp('next_surfacing_at', { withTimezone: true }),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    // Issue #234: the optional `reason` of the LATEST transition (memory
    // content, hard rule 6). Every status change writes it — the reason when
    // one was given, NULL otherwise — so it never outlives the transition it
    // explains. Kept on the row (not the append-only memory_events payload) so
    // account erasure can redact it in place.
    lastResolutionReason: text('last_resolution_reason'),
    // Issue #662: the explicit done-condition, a GitHub issue/PR URL or the
    // memory id of a commitment or blocker (`doneWhenSchema`). User-declared
    // text, so erasure clears it and it is never logged (hard rule 6).
    doneWhen: text('done_when'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'commitments_memory_fk',
      columns: [t.userId, t.memoryId],
      foreignColumns: [memories.userId, memories.id],
    }).onDelete('cascade'),
    uniqueIndex('commitments_memory_idx').on(t.userId, t.memoryId),
    index('commitments_surfacing_idx').on(t.userId, t.status, t.nextSurfacingAt),
    check('commitments_status_check', enumCheckSql(t.status, commitmentStatusSchema.options)),
    check(
      'commitments_last_resolution_reason_length_check',
      charLengthCheckSql(t.lastResolutionReason, 1, MAX_RESOLUTION_REASON_LENGTH),
    ),
    check(
      'commitments_done_when_length_check',
      charLengthCheckSql(t.doneWhen, 1, MAX_DONE_WHEN_LENGTH),
    ),
    tenantPolicy(),
  ],
)

export const facts = pgTable(
  'facts',
  {
    id: uuid('id').primaryKey().default(uuidv7()),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    memoryId: uuid('memory_id').notNull(),
    sourceFactProposalId: uuid('source_fact_proposal_id'),
    subject: text('subject').notNull(),
    predicate: text('predicate').notNull(),
    value: text('value').notNull(),
    confidence: real('confidence'),
    // Writer-declared, set at insert and never updated; NULL is unknown.
    basis: text('basis'),
    validFrom: timestamp('valid_from', { withTimezone: true }).notNull().defaultNow(),
    validTo: timestamp('valid_to', { withTimezone: true }),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'facts_memory_fk',
      columns: [t.userId, t.memoryId],
      foreignColumns: [memories.userId, memories.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'facts_proposal_fk',
      columns: [t.userId, t.sourceFactProposalId],
      foreignColumns: [factProposals.userId, factProposals.id],
    }),
    index('facts_proposal_idx').on(t.userId, t.sourceFactProposalId),
    // No uniqueness on (subject, predicate): bi-temporal history keeps every
    // assertion; "currently true" is a validity query, not a constraint.
    index('facts_subject_idx').on(t.userId, t.subject, t.predicate),
    check('facts_basis_check', enumCheckSql(t.basis, factBasisSchema.options)),
    check('facts_validity_check', sql`${t.validTo} IS NULL OR ${t.validFrom} <= ${t.validTo}`),
    tenantPolicy(),
  ],
)

export const consolidationProposals = pgTable(
  'consolidation_proposals',
  {
    id: uuid('id').primaryKey().default(uuidv7()),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    fromId: uuid('from_id').notNull(),
    toId: uuid('to_id').notNull(),
    edgeType: text('edge_type').notNull(),
    // S1 graduates: per-type precision must be auditable
    memoryType: text('memory_type').notNull(),
    similarity: real('similarity').notNull(),
    rationale: text('rationale'),
    status: text('status').notNull().default('proposed'),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('consolidation_proposals_tenant_id_uq').on(t.userId, t.id),
    foreignKey({
      name: 'proposals_from_fk',
      columns: [t.userId, t.fromId],
      foreignColumns: [memories.userId, memories.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'proposals_to_fk',
      columns: [t.userId, t.toId],
      foreignColumns: [memories.userId, memories.id],
    }).onDelete('cascade'),
    // one OPEN proposal per candidate edge — a concurrency guard for the insert
    // path only. Settled pairs (applied OR rejected, any orientation) are excluded
    // at candidate time by findSimilarPairs (issue #220), so a rejection is final
    // for the pair and this index never has to see the repeat.
    uniqueIndex('proposals_open_idx')
      .on(t.userId, t.fromId, t.toId, t.edgeType)
      .where(sql`status = 'proposed'`),
    index('proposals_review_idx').on(t.userId, t.status, t.createdAt),
    check('proposals_edge_check', enumCheckSql(t.edgeType, edgeTypeSchema.options)),
    check('proposals_type_check', enumCheckSql(t.memoryType, memoryTypeSchema.options)),
    check('proposals_status_check', enumCheckSql(t.status, proposalStatusSchema.options)),
    tenantPolicy(),
  ],
)

// Staging area for extracted facts: a candidate stays here until a human
// accepts it, so nothing an extractor produced becomes queryable truth in
// `facts` without review. A sibling table rather than a discriminator column on
// consolidation_proposals — edge proposals and fact proposals share only a
// status FSM, and folding them together would force relaxing shipped NOT NULLs
// on a table whose insert path is already load-bearing (ADR-0011: compose
// beside shipped objects, never reshape them).
export const factProposals = pgTable(
  'fact_proposals',
  {
    id: uuid('id').primaryKey().default(uuidv7()),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    memoryId: uuid('memory_id').notNull(),
    subject: text('subject').notNull(),
    predicate: text('predicate').notNull(),
    value: text('value').notNull(),
    confidence: real('confidence'),
    // Nullable unlike facts.valid_from: an extractor often cannot date an
    // assertion, and the reviewer supplies the window on accept. facts keeps
    // its NOT NULL default now() — a proposal is not yet an assertion.
    validFrom: timestamp('valid_from', { withTimezone: true }),
    validTo: timestamp('valid_to', { withTimezone: true }),
    // Mirrors consolidation_proposals.memory_type: per-type precision of the
    // extractor must be auditable before any of it is trusted.
    memoryType: text('memory_type').notNull(),
    rationale: text('rationale'),
    status: text('status').notNull().default('proposed'),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('fact_proposals_tenant_id_uq').on(t.userId, t.id),
    foreignKey({
      name: 'fact_proposals_memory_fk',
      columns: [t.userId, t.memoryId],
      foreignColumns: [memories.userId, memories.id],
    }).onDelete('cascade'),
    // one OPEN proposal per candidate fact; re-proposal after rejection allowed
    // (mirrors proposals_open_idx). The eventual insert path's ON CONFLICT
    // target must byte-mirror these columns, this expression, and this predicate.
    //
    // value is indexed as md5(value), not verbatim: it is unbounded text at the
    // DB and a long multi-byte value would blow btree's ~2704-byte tuple limit,
    // failing a LEGITIMATE insert with "index row size exceeds btree maximum".
    // The digest is fixed-width and collision risk here is irrelevant — a
    // collision can only merge two open proposals on the same (memory, subject,
    // predicate). subject/predicate stay verbatim: both are Zod-bounded well
    // under the limit, and keeping them readable makes the index usable for the
    // review lookup too.
    //
    // What the key deliberately OMITS is as load-bearing as what it contains:
    // memory_type, confidence, and the validity window are NOT part of it, so
    // two extractions of the same triple collapse to ONE open proposal and the
    // FIRST one's metadata wins. Re-proposing with a better confidence or a
    // corrected window is therefore a no-op until the open row is decided.
    uniqueIndex('fact_proposals_open_idx')
      .on(t.userId, t.memoryId, t.subject, t.predicate, sql`md5(${t.value})`)
      .where(sql`status = 'proposed'`),
    index('fact_proposals_review_idx').on(t.userId, t.status, t.createdAt),
    check('fact_proposals_type_check', enumCheckSql(t.memoryType, memoryTypeSchema.options)),
    check('fact_proposals_status_check', enumCheckSql(t.status, proposalStatusSchema.options)),
    // Stricter than facts_validity_check because valid_from is nullable here.
    // The plain `valid_to IS NULL OR valid_from <= valid_to` would evaluate to
    // NULL — i.e. PASS — for valid_from NULL with valid_to set: an interval
    // that ends but never begins. That state is unrepresentable in facts
    // (valid_from is NOT NULL there), so admitting it would only defer the
    // failure to accept time, on a row a human already approved.
    check(
      'fact_proposals_validity_check',
      sql`${t.validTo} IS NULL OR (${t.validFrom} IS NOT NULL AND ${t.validFrom} <= ${t.validTo})`,
    ),
    tenantPolicy(),
  ],
)

/**
 * Resolution proposals: a commitment that is probably done, waiting for a
 * reviewer. Two sources stage them (`source`). The session closer (issue #229)
 * stages its MID band: a typed judgment says a briefed commitment was PLAUSIBLY
 * completed (LOW <= p < HIGH), with the run and the probability. The evidence
 * checker (issue #662) stages an observed done state of the commitment's
 * `doneWhen` reference, with no run and no probability. `review_proposals`
 * accepts (resolving the commitment as the reviewer) or rejects one. A review
 * row, not memory data: accepting writes the commitment transition, never this
 * table's content.
 *
 * `evidence_reference` is user-declared text (a copy of the commitment's
 * `doneWhen`): account erasure clears it in place and it is never logged (hard
 * rule 6). Every other column is an id, a number, an enum or a timestamp.
 */
export const resolutionProposals = pgTable(
  'resolution_proposals',
  {
    id: uuid('id').primaryKey().default(uuidv7()),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    // The commitment's MEMORY id — what resolve and get_memories key on.
    memoryId: uuid('memory_id').notNull(),
    // Typed for readers only ($type changes no SQL); the generated CHECKs
    // below hold the values.
    source: text('source').$type<ResolutionProposalSource>().notNull().default('closer'),
    // Closer rows only (RESOLUTION_PROPOSAL_FIELDS_BY_SOURCE).
    sessionRunId: uuid('session_run_id'),
    // Double precision: a float4 0.8 reads back as 0.800000011920929.
    probability: doublePrecision('probability'),
    // Evidence rows only: the `doneWhen` reference checked, the done state the
    // check observed, and when it observed it (the client's clock, bounded by
    // the staging route).
    evidenceReference: text('evidence_reference'),
    evidenceState: text('evidence_state').$type<EvidenceDoneState>(),
    evidenceObservedAt: timestamp('evidence_observed_at', { withTimezone: true }),
    status: text('status').notNull().default('proposed'),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('resolution_proposals_tenant_id_uq').on(t.userId, t.id),
    foreignKey({
      name: 'resolution_proposals_memory_fk',
      columns: [t.userId, t.memoryId],
      foreignColumns: [memories.userId, memories.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'resolution_proposals_session_fk',
      columns: [t.userId, t.sessionRunId],
      foreignColumns: [agentSessions.userId, agentSessions.id],
    }).onDelete('cascade'),
    // One OPEN proposal per commitment: a later pass that judges the same
    // commitment mid-band again is a no-op until a reviewer decides the open
    // one; re-proposal after a rejection is allowed (the proposals_open_idx
    // precedent). The insert's ON CONFLICT target must mirror this index.
    uniqueIndex('resolution_proposals_open_idx')
      .on(t.userId, t.memoryId)
      .where(sql`status = 'proposed'`),
    // One proposal per (run, commitment) EVER: a retried closer pass must not
    // re-stage a proposal a reviewer already decided in between.
    uniqueIndex('resolution_proposals_run_memory_uq').on(t.userId, t.sessionRunId, t.memoryId),
    // One evidence proposal per (commitment, reference, state) EVER, whatever
    // its status: a rejected one is never staged again for the same evidence,
    // while a different reference or state may stage. Erasure nulls the
    // reference, and NULLs are distinct, so redaction can never collide here.
    uniqueIndex('resolution_proposals_evidence_uq')
      .on(t.userId, t.memoryId, t.evidenceReference, t.evidenceState)
      .where(sql`source = 'evidence'`),
    index('resolution_proposals_review_idx').on(t.userId, t.status, t.createdAt),
    check(
      'resolution_proposals_status_check',
      enumCheckSql(t.status, proposalStatusSchema.options),
    ),
    check(
      'resolution_proposals_source_check',
      enumCheckSql(t.source, resolutionProposalSourceSchema.options),
    ),
    check(
      'resolution_proposals_evidence_state_check',
      enumCheckSql(t.evidenceState, evidenceDoneStateSchema.options),
    ),
    check(
      'resolution_proposals_evidence_reference_length_check',
      charLengthCheckSql(t.evidenceReference, 1, MAX_DONE_WHEN_LENGTH),
    ),
    check(
      'resolution_proposals_session_run_by_source_check',
      modeNullableValueCheckSql(
        t.source,
        t.sessionRunId,
        RESOLUTION_PROPOSAL_FIELDS_BY_SOURCE.sessionRunId,
      ),
    ),
    check(
      'resolution_proposals_probability_by_source_check',
      modeNullableValueCheckSql(
        t.source,
        t.probability,
        RESOLUTION_PROPOSAL_FIELDS_BY_SOURCE.probability,
      ),
    ),
    check(
      'resolution_proposals_evidence_reference_by_source_check',
      modeNullableValueCheckSql(
        t.source,
        t.evidenceReference,
        RESOLUTION_PROPOSAL_FIELDS_BY_SOURCE.evidenceReference,
      ),
    ),
    check(
      'resolution_proposals_evidence_state_by_source_check',
      modeNullableValueCheckSql(
        t.source,
        t.evidenceState,
        RESOLUTION_PROPOSAL_FIELDS_BY_SOURCE.evidenceState,
      ),
    ),
    check(
      'resolution_proposals_evidence_observed_at_by_source_check',
      modeNullableValueCheckSql(
        t.source,
        t.evidenceObservedAt,
        RESOLUTION_PROPOSAL_FIELDS_BY_SOURCE.evidenceObservedAt,
      ),
    ),
    check(
      'resolution_proposals_probability_check',
      sql`${t.probability} >= ${sql.raw(String(PROBABILITY_BOUNDS.min))} AND ${t.probability} <= ${sql.raw(String(PROBABILITY_BOUNDS.max))}`,
    ),
    tenantPolicy(),
  ],
)

/**
 * Forgetting-pass verdicts (docs/concepts/forgetting-pass.mdx). One row per
 * judged memory and action. A non-keep verdict waits as a `proposed` row for a
 * human yes. A keep verdict is stored `dismissed`, is never listed, and stops
 * the pass from judging the memory again until its freshness moves.
 *
 * No user text: ids, a probability, the judge's choice distribution (keys are
 * action names and item refs) and the pinned model name.
 */
export const retentionProposals = pgTable(
  'retention_proposals',
  {
    id: uuid('id').primaryKey().default(uuidv7()),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    // The memory the verdict is about.
    memoryId: uuid('memory_id').notNull(),
    action: text('action').notNull(),
    // The newer memory (supersede) or the other side (conflict); NULL otherwise.
    relatedMemoryId: uuid('related_memory_id'),
    // The chosen key's probability. Double precision, as on resolution_proposals.
    probability: doublePrecision('probability').notNull(),
    // The full choice distribution, kept so thresholds can be recalibrated.
    probabilities: jsonb('probabilities').$type<Record<string, number>>().notNull(),
    // The pinned judge model that produced the verdict.
    model: text('model').notNull(),
    status: text('status').notNull().default('proposed'),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('retention_proposals_tenant_id_uq').on(t.userId, t.id),
    foreignKey({
      name: 'retention_proposals_memory_fk',
      columns: [t.userId, t.memoryId],
      foreignColumns: [memories.userId, memories.id],
    }).onDelete('cascade'),
    // MATCH SIMPLE: a NULL related_memory_id is not checked.
    foreignKey({
      name: 'retention_proposals_related_memory_fk',
      columns: [t.userId, t.relatedMemoryId],
      foreignColumns: [memories.userId, memories.id],
    }).onDelete('cascade'),
    // One OPEN proposal per memory and action; a later pass is a no-op until a
    // reviewer decides it. The insert's ON CONFLICT relies on this index.
    uniqueIndex('retention_proposals_open_idx')
      .on(t.userId, t.memoryId, t.action)
      .where(sql`status = 'proposed'`),
    index('retention_proposals_review_idx').on(t.userId, t.status, t.createdAt),
    check(
      'retention_proposals_action_check',
      enumCheckSql(t.action, retentionActionSchema.options),
    ),
    check(
      'retention_proposals_status_check',
      enumCheckSql(t.status, retentionProposalStatusSchema.options),
    ),
    check(
      'retention_proposals_probability_check',
      sql`${t.probability} >= ${sql.raw(String(PROBABILITY_BOUNDS.min))} AND ${t.probability} <= ${sql.raw(String(PROBABILITY_BOUNDS.max))}`,
    ),
    // supersede and conflict name a second memory; keep and archive never do.
    check(
      'retention_proposals_related_check',
      sql`(${enumCheckSql(t.action, RETENTION_ACTIONS_WITH_RELATED)}) = (${t.relatedMemoryId} IS NOT NULL)`,
    ),
    // A memory never supersedes or conflicts with itself.
    check(
      'retention_proposals_distinct_check',
      sql`${t.relatedMemoryId} IS NULL OR ${t.relatedMemoryId} <> ${t.memoryId}`,
    ),
    tenantPolicy(),
  ],
)

export const scopes = pgTable(
  'scopes',
  {
    id: uuid('id').primaryKey().default(uuidv7()),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    aliases: jsonb('aliases').notNull().default([]).$type<string[]>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('scopes_name_idx').on(t.userId, t.name), tenantPolicy()],
)
