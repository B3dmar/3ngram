// SPDX-License-Identifier: Apache-2.0
// Session-control table (docs/concepts/session-continuity.mdx). User-owned:
// explicit user_id, RLS + FORCE, unique natural key (user_id, agent, session_id),
// user_id-leading indexes. UPDATE is granted (lease, close); DELETE is
// not — close is an update. Not in the retrieval path.
import {
  agentSessionSourceSchema,
  type BriefedMemory,
  type BriefingSelectorV2Input,
  type WatchedMemory,
} from '@3ngram/schema'
import { sql } from 'drizzle-orm'
import {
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
    briefingDeliveredAt: timestamp('briefing_delivered_at', { withTimezone: true }),
    briefedMemories: jsonb('briefed_memories').notNull().default([]).$type<BriefedMemory[]>(),
    // Ids and the state last delivered for each, never topics (issue #773).
    // NULL: not tracked. [] : tracked, nothing shown.
    watchedMemories: jsonb('watched_memories').$type<WatchedMemory[]>(),
    // DELIBERATELY ABSENT, though the database still has them (issue #728):
    // `last_message_excerpt`, `triage_status`, `triage_attempt_id`,
    // `triage_armed_at`, `triage_attempt_log`, `triage_attempt_count`,
    // `last_triaged_event_ids`, `needs_look`, `closer_failure_count`,
    // `closer_next_attempt_at`, plus `agent_sessions_closer_idx` and
    // `agent_sessions_triage_check`. All were the removed session closer's and
    // Stop nudge's (issue #673); a later release drops them. They leave the
    // schema first because Drizzle INSERTs name every schema column, so a
    // release still listing a dropped column fails every INSERT during the
    // migrate-then-deploy window. Each is nullable or defaulted, so INSERTs that
    // omit them work. Since the 0061 snapshot, `drizzle-kit generate` no longer
    // sees them and will NOT emit their removal: that later migration (index,
    // check, then columns) must be hand-written.
  },
  (t) => [
    unique('agent_sessions_tenant_id_uq').on(t.userId, t.id),
    unique('agent_sessions_natural_key').on(t.userId, t.agent, t.sessionId),
    index('agent_sessions_lease_idx').on(t.userId, t.lastSeenAt).where(sql`${t.closedAt} IS NULL`),
    check('agent_sessions_source_check', enumCheckSql(t.source, agentSessionSourceSchema.options)),
    tenantPolicy(),
  ],
)
