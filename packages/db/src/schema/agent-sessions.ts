// SPDX-License-Identifier: Apache-2.0
// Session-control table (docs/concepts/session-continuity.mdx). User-owned:
// explicit user_id, RLS + FORCE, unique natural key (user_id, agent, session_id),
// user_id-leading indexes. UPDATE is granted (lease, triage, close); DELETE is
// not — close is an update. Not in the retrieval path.
import {
  agentSessionSourceSchema,
  agentSessionTriageStatusSchema,
  type BriefedMemory,
  type BriefingSelectorV2Input,
  type TriageAttemptLogEntry,
} from '@3ngram/schema'
import { sql } from 'drizzle-orm'
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core'
import { enumCheckSql, tenantPolicy } from './helpers.js'
import { users } from './identity.js'

const uuidv7 = () => sql`uuidv7()`

export const agentSessions = pgTable(
  'agent_sessions',
  {
    id: uuid('id').primaryKey().default(uuidv7()),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    agent: text('agent').notNull(),
    sessionId: text('session_id').notNull(),
    source: text('source').notNull(),
    project: text('project'),
    scope: text('scope'),
    selector: jsonb('selector').notNull().$type<BriefingSelectorV2Input>(),
    openedAt: timestamp('opened_at', { withTimezone: true }).notNull().defaultNow(),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    activationEpoch: integer('activation_epoch').notNull().default(1),
    triageStatus: text('triage_status').notNull().default('idle'),
    triageAttemptId: uuid('triage_attempt_id'),
    // WHEN the current attempt was armed. Stamped by armAttempt. NULL means
    // one of three things:
    // - no attempt has ever been armed on this row;
    // - the row predates this column (on a `pending` row that reads as "age
    //   unknown", which the age guard treats as the pre-guard behavior; see
    //   the removed evaluateTriageEntry);
    // - a defensive complete released the last attempt unshown (issue #461).
    // Only that last case clears it, and it always leaves `pending`, so the
    // age guard never reads the cleared stamp; the re-arm cooldown sees no
    // stamp. Otherwise the stamp outlives the attempt: a terminal status
    // already says the attempt is over, and the cooldown reads the last arm
    // time. Each attempt's arm time stays in triage_attempt_log.
    triageArmedAt: timestamp('triage_armed_at', { withTimezone: true }),
    // THE INTERACTIVE NUDGE HISTORY (issue #203). Appended by `armAttempt`,
    // finalized in place by `completeSessionTriage`; the closer's claims are
    // not logged — the log measures the Stop nudge (ignore-rate), not the
    // background worker. Bounded at MAX_TRIAGE_ATTEMPT_LOG, dropping the
    // OLDEST; `triage_attempt_count` keeps the true total — of attempts armed
    // since the column shipped (migration 0037 backfills the one recoverable
    // in-flight `pending` attempt; terminal pre-log attempts left no
    // recoverable identity and are not invented) — so a trimmed log is
    // detectable. Ids, instants and outcome words only — no memory content.
    triageAttemptLog: jsonb('triage_attempt_log')
      .notNull()
      .default([])
      .$type<TriageAttemptLogEntry[]>(),
    triageAttemptCount: integer('triage_attempt_count').notNull().default(0),
    lastTriagedEventIds: jsonb('last_triaged_event_ids').notNull().default([]).$type<string[]>(),
    briefingDeliveredAt: timestamp('briefing_delivered_at', { withTimezone: true }),
    briefedMemories: jsonb('briefed_memories').notNull().default([]).$type<BriefedMemory[]>(),
    // `last_message_excerpt text NULL` is DELIBERATELY ABSENT from this table.
    // The column still exists in the database: closer deprecation step 3
    // (issue #673) removed it from the code in v1.19.0 and migration 0060 NULLed
    // every stored value; v1.20.0 drops the column. It must stay out of the
    // schema first because Drizzle INSERTs name every schema column (unset ones
    // as `default`), so a release whose schema still lists a dropped column
    // fails on every INSERT during the migrate-then-deploy window.
    // THE CLOSER'S SCAN DISCRIMINATOR (issue #183). "This run may hold a
    // provenance event outside `last_triaged_event_ids`." Not user content and
    // not part of the Stop-handshake vocabulary — `triage_status` stays exactly
    // the five words layer 4 reads. The closer that maintained it was removed (issue #673); the column is dropped later.
    needsLook: boolean('needs_look').notNull().default(false),
    // THE PER-ROW BACKOFF (issue #184). Consecutive closer-pass FAILURES for
    // this row (a thrown exception — gateway, DB, an unparseable verdict — not
    // a deliberate skip, which already settles or stays transiently eligible by
    // design). Stamped by `recordCloserFailure`, honored by
    // `closerCandidatePredicate`'s WHERE leg (NOT the partial index below —
    // `closerNextAttemptAt <= now()` is not IMMUTABLE, so Postgres refuses it on
    // CREATE INDEX; needs_look is a stored boolean and has no such problem), and
    // reset to 0/NULL on a successful `finishSessionTriage` or a resurrect. Never
    // makes a row permanently ineligible — see `closerBackoffDelayMs`.
    closerFailureCount: integer('closer_failure_count').notNull().default(0),
    closerNextAttemptAt: timestamp('closer_next_attempt_at', { withTimezone: true }),
  },
  (t) => [
    unique('agent_sessions_tenant_id_uq').on(t.userId, t.id),
    unique('agent_sessions_natural_key').on(t.userId, t.agent, t.sessionId),
    index('agent_sessions_lease_idx').on(t.userId, t.lastSeenAt).where(sql`${t.closedAt} IS NULL`),
    // The closer's candidate scan is the exact OPPOSITE predicate to the lease
    // index (`closed_at IS NOT NULL`, ordered by `closed_at`), so that index
    // cannot serve it: a tenant with a long session history would re-scan and
    // re-sort every row of it on each sweep tick. LIMIT bounds the rows
    // returned, not the work done, and agent_sessions is never routinely
    // deleted. Excluding the terminal status keeps the index to rows a closer
    // could still act on.
    //
    // SETTLED HISTORY LEAVES THE INDEX (issue #183). `completed` is the terminal
    // state of the HAPPY path, so without the `needs_look` leg every session a
    // tenant ever ran stays in the index and — sorted by `closed_at` — sorts
    // FIRST, ahead of the backlog the scan is actually looking for. The cost
    // then grows with history rather than with load. `needs_look` is the one bit
    // that distinguishes a settled `completed` row from one that may still hold
    // an event outside its watermark, and only the latter can ever be a
    // candidate, so only the latter belongs here.
    index('agent_sessions_closer_idx')
      .on(t.userId, t.closedAt)
      .where(
        sql`${t.closedAt} IS NOT NULL AND ${t.triageStatus} <> 'overflowed' AND (${t.triageStatus} <> 'completed' OR ${t.needsLook})`,
      ),
    check('agent_sessions_source_check', enumCheckSql(t.source, agentSessionSourceSchema.options)),
    check(
      'agent_sessions_triage_check',
      enumCheckSql(t.triageStatus, agentSessionTriageStatusSchema.options),
    ),
    tenantPolicy(),
  ],
)
