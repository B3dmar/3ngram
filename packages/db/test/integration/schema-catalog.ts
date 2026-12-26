// SPDX-License-Identifier: Apache-2.0
// Schema drift, part 2 (issue #143): builds a scratch database from src/schema
// alone and compares its catalog with the migrated database's. Postgres
// normalises the expressions on both sides, so no SQL text is parsed here.
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api'
import pg from 'pg'
import { differences, schemaJson } from '../schema-json.js'
import { ownerPool } from './helpers.js'

// Each row is one named object and its definition. FORCE ROW LEVEL SECURITY is
// not read: Drizzle cannot declare it, so migration-roundtrip.int.test.ts
// checks it on the migrated database alone.
const CATALOG = `
  WITH t AS (SELECT oid, relname, relkind, relrowsecurity FROM pg_class
              WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p', 'v', 'm'))
  SELECT 'table ' || relname AS key, concat_ws(' ', relkind, 'rls', relrowsecurity) AS def FROM t
  UNION ALL
  SELECT format('column %s.%s', t.relname, a.attname),
         concat_ws(' ', format_type(a.atttypid, a.atttypmod), 'notnull', a.attnotnull,
                   'default', pg_get_expr(d.adbin, d.adrelid), a.attgenerated, a.attidentity)
    FROM t JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum > 0 AND NOT a.attisdropped
    LEFT JOIN pg_attrdef d ON d.adrelid = t.oid AND d.adnum = a.attnum
  UNION ALL
  SELECT format('index %s.%s', t.relname, c.relname), pg_get_indexdef(i.indexrelid)
    FROM t JOIN pg_index i ON i.indrelid = t.oid JOIN pg_class c ON c.oid = i.indexrelid
  UNION ALL
  SELECT format('constraint %s.%s', t.relname, c.conname), pg_get_constraintdef(c.oid)
    FROM t JOIN pg_constraint c ON c.conrelid = t.oid AND c.contype <> 'n'
  UNION ALL
  SELECT format('policy %s.%s', tablename, policyname),
         concat_ws(' ', permissive, roles::text, cmd, qual, with_check)
    FROM pg_policies WHERE schemaname = 'public'`

async function catalog(db: pg.Pool | pg.Client): Promise<Map<string, string>> {
  const { rows } = await db.query<{ key: string; def: string }>(CATALOG)
  return new Map(rows.map((row) => [row.key, row.def]))
}

async function schemaCatalog(): Promise<Map<string, string>> {
  const statements = await generateMigration(generateDrizzleJson({}), await schemaJson())
  const name = `schema_drift_${process.pid}`
  await ownerPool.query(`CREATE DATABASE ${name}`)
  try {
    const url = new URL(String(process.env.DATABASE_URL_UNPOOLED))
    url.pathname = `/${name}`
    const scratch = new pg.Client({ connectionString: url.href })
    await scratch.connect()
    try {
      await scratch.query('CREATE EXTENSION vector')
      for (const statement of statements) await scratch.query(statement)
      return await catalog(scratch)
    } finally {
      await scratch.end()
    }
  } finally {
    await ownerPool.query(`DROP DATABASE ${name} WITH (FORCE)`)
  }
}

// Everything below is in a migrated database but not in src/schema, on purpose.
// Each entry is one exact name, and an entry that stops applying fails the test.
const SQL_ONLY = [
  // #728: the removed session closer's objects. A later release drops them.
  ...[
    'closer_failure_count',
    'closer_next_attempt_at',
    'last_message_excerpt',
    'last_triaged_event_ids',
    'needs_look',
    'triage_armed_at',
    'triage_attempt_count',
    'triage_attempt_id',
    'triage_attempt_log',
    'triage_status',
  ].map((column) => `column agent_sessions.${column}`),
  'index agent_sessions.agent_sessions_closer_idx',
  'constraint agent_sessions.agent_sessions_triage_check',
  // 0006: a generated tsvector and its GIN index, hand-written for full-text search.
  'column memories.search_tsv',
  'index memories.memories_search_tsv_idx',
]
// 0048 adds these NOT VALID to avoid a locking scan. Drizzle cannot declare that.
const NOT_VALID = [
  'constraint oauth_codes.oauth_codes_actor_user_id_users_id_fk',
  'constraint oauth_tokens.oauth_tokens_actor_user_id_users_id_fk',
]
// Platform billing owns these; drizzle.config.ts `tablesFilter` excludes them.
const PLATFORM_TABLES = ['stripe_events', 'subscriptions']

/** Differences between the migrated database and src/schema, one per object. */
export async function catalogDrift(): Promise<string[]> {
  const migrated = await catalog(ownerPool)
  const declared = await schemaCatalog()
  const stale: string[] = []
  for (const key of SQL_ONLY) {
    if (declared.has(key) || !migrated.delete(key)) stale.push(key)
  }
  for (const key of NOT_VALID) {
    const def = migrated.get(key)
    if (def?.endsWith(' NOT VALID')) migrated.set(key, def.slice(0, -' NOT VALID'.length))
    else stale.push(key)
  }
  for (const table of PLATFORM_TABLES) {
    if (declared.has(`table ${table}`) || !migrated.has(`table ${table}`)) stale.push(table)
    // `table x`, `column x.y`, `index x.y`, `constraint x.y`, `policy x.y`
    for (const key of migrated.keys()) {
      if (key.split(/[ .]/)[1] === table) migrated.delete(key)
    }
  }
  return [
    ...differences(migrated, declared, ['migrations', 'src/schema']),
    ...stale.map((name) => `${name}: listed as an exception but no longer is one`),
  ]
}
