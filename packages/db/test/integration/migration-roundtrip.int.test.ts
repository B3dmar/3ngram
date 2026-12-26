// SPDX-License-Identifier: Apache-2.0
// Mandatory suite 4 (docs/concepts/testing.mdx): the migrated database matches the schema
// the code believes in — structure drift detector (owner connection).

import { getTableConfig } from 'drizzle-orm/pg-core'
import { afterAll, describe, expect, it } from 'vitest'
import { runMigrations } from '../../src/migrate.js'
import { agentSessions } from '../../src/schema/agent-sessions.js'
import { closePools, ownerPool } from './helpers.js'
import { catalogDrift } from './schema-catalog.js'

afterAll(closePools)

describe('migration round-trip structure', () => {
  it('runMigrations() completes: drizzle migrate + provision-roles via simple protocol (DO-block safe)', async () => {
    // Regression for the migrator bug: provision-roles.sql was executed via
    // db.execute(sql.raw(...)) (extended protocol), which rejects its `DO $$…$$`
    // block and multi-statement body. runMigrations() now runs it over the pg
    // simple protocol. This asserts the whole path completes (idempotent re-run)
    // and that provision-roles grants landed for the runtime role.
    await expect(runMigrations()).resolves.toBeUndefined()
    const role = process.env.RUNTIME_DB_ROLE ?? 'app_user'
    const r = await ownerPool.query(`SELECT has_schema_privilege($1, 'public', 'USAGE') AS ok`, [
      role,
    ])
    expect(r.rows[0].ok).toBe(true)
  })

  // PHYSICAL TABLE COUNT: bump EXPECTED_TABLES (and the ledger below) when a
  // migration adds a table, RLS or not.
  const EXPECTED_TABLES = 33
  it(`all ${EXPECTED_TABLES} tables exist`, async () => {
    const r = await ownerPool.query(
      `SELECT count(*) AS n FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name NOT LIKE '\\_\\_%'`,
    )
    // 16 + password_reset_tokens (0015) + email_verification_tokens (0017)
    // + the four 0022 cost/plan tables + budget_reservations (0023)
    // + user_profile_attributes (0026) = 24, + user_retrieval_policy (0030) = 25
    // + fact_proposals (0031) = 26, + agent_sessions (0032) = 27
    // + user_write_scope_policy (0039) = 28
    // + rate_limits (0042) = 29
    // + user_judgment_policy (0043) = 30, + resolution_proposals (0044) = 31
    // + retention_proposals (0045) = 32, + account_grants (0058) = 33
    expect(Number(r.rows[0].n)).toBe(EXPECTED_TABLES)
  })

  // TENANT POLICY COUNT: bump only for a table that gets a tenant_isolation
  // policy (a system table without RLS leaves this unchanged).
  const EXPECTED_TENANT_POLICIES = 26
  it(`${EXPECTED_TENANT_POLICIES} tenant_isolation policies, all with the NULLIF guard`, async () => {
    const r = await ownerPool.query(
      `SELECT count(*) AS n FROM pg_policies WHERE policyname = 'tenant_isolation'
       AND qual LIKE '%NULLIF%'`,
    )
    // 12 + password_reset_tokens (0015) + email_verification_tokens (0017)
    // + the two 0022 tenant-scoped cost tables + budget_reservations (0023)
    // + user_profile_attributes (0026) = 18, + audit_log (0029) = 19,
    // + user_retrieval_policy (0030) = 20, + fact_proposals (0031) = 21
    // + agent_sessions (0032) = 22, + user_write_scope_policy (0039) = 23
    // + user_judgment_policy (0043) = 24, + resolution_proposals (0044) = 25
    // + retention_proposals (0045) = 26
    // (the two 0022 service/global tables have no RLS)
    expect(Number(r.rows[0].n)).toBe(EXPECTED_TENANT_POLICIES)
  })

  it('keeps the closer columns, index and check out of the Drizzle schema only (#728)', async () => {
    // The physical drop is a later release. Every column must be nullable or
    // defaulted, because INSERTs built from the schema no longer name it.
    const retained = [
      'closer_failure_count',
      'closer_next_attempt_at',
      'last_triaged_event_ids',
      'needs_look',
      'triage_armed_at',
      'triage_attempt_count',
      'triage_attempt_id',
      'triage_attempt_log',
      'triage_status',
    ]
    const columns = await ownerPool.query(
      `SELECT column_name, is_nullable = 'YES' OR column_default IS NOT NULL AS omittable
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'agent_sessions' AND column_name = ANY($1)
        ORDER BY column_name`,
      [retained],
    )
    expect(columns.rows).toEqual(retained.map((column_name) => ({ column_name, omittable: true })))
    const objects = await ownerPool.query(
      `SELECT to_regclass('public.agent_sessions_closer_idx') IS NOT NULL AS index,
              EXISTS (SELECT 1 FROM pg_constraint
                       WHERE conname = 'agent_sessions_triage_check') AS check`,
    )
    expect(objects.rows).toEqual([{ index: true, check: true }])
    const table = getTableConfig(agentSessions)
    const declared = table.columns.map((column) => column.name)
    expect(declared.filter((name) => retained.includes(name))).toEqual([])
    expect(table.indexes.map((i) => i.config.name)).not.toContain('agent_sessions_closer_idx')
    expect(table.checks.map((c) => c.name)).not.toContain('agent_sessions_triage_check')
  })

  it('the migrated database matches src/schema, apart from named exceptions (#143)', async () => {
    expect(await catalogDrift()).toEqual([])
  })

  it('every table with row level security also forces it (#143)', async () => {
    const r = await ownerPool.query<{ relname: string; forced: boolean }>(
      `SELECT relname, relforcerowsecurity AS forced FROM pg_class
        WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p') AND relrowsecurity
        ORDER BY relname`,
    )
    expect(r.rows.length).toBeGreaterThan(0)
    // Exact names, so a table that gains FORCE must also leave this list.
    expect(r.rows.filter((t) => !t.forced).map((t) => t.relname)).toEqual([
      // 0028: the SECURITY DEFINER auth resolvers look credentials up before any
      // tenant exists, which needs the owner to bypass RLS.
      'api_keys',
      // 0029: owner-side maintenance and the migration connection stay unaffected.
      'audit_log',
      // 0028, as api_keys.
      'email_verification_tokens',
      'oauth_codes',
      'oauth_tokens',
      'password_reset_tokens',
      'user_sessions',
    ])
  })

  it('FSM trigger is armed on commitments', async () => {
    const r = await ownerPool.query(
      `SELECT count(*) AS n FROM pg_trigger WHERE tgname = 'commitments_fsm_guard'`,
    )
    expect(Number(r.rows[0].n)).toBe(1)
  })

  it('oauth_clients persists confidential-client fields (S4 / PR #52 review)', async () => {
    const r = await ownerPool.query(
      `SELECT column_name, is_nullable, column_default FROM information_schema.columns
       WHERE table_name = 'oauth_clients' AND column_name IN ('token_endpoint_auth_method', 'client_secret_hash')
       ORDER BY column_name`,
    )
    expect(r.rows.map((x) => x.column_name)).toEqual([
      'client_secret_hash',
      'token_endpoint_auth_method',
    ])
    expect(r.rows[1].column_default).toContain('none')
    expect(r.rows[0].is_nullable).toBe('YES')
  })

  it('oauth_clients rejects invalid auth methods and inconsistent secrets (0005)', async () => {
    // typo'd method
    await expect(
      ownerPool.query(
        `INSERT INTO oauth_clients (client_id, client_name, redirect_uris, token_endpoint_auth_method)
         VALUES ('probe1', 'p', '[]', 'client_secret_psot')`,
      ),
    ).rejects.toThrow(/oauth_clients_auth_method_check/)
    // confidential without a secret hash
    await expect(
      ownerPool.query(
        `INSERT INTO oauth_clients (client_id, client_name, redirect_uris, token_endpoint_auth_method)
         VALUES ('probe2', 'p', '[]', 'client_secret_post')`,
      ),
    ).rejects.toThrow(/oauth_clients_secret_consistency_check/)
    // public WITH a secret hash
    await expect(
      ownerPool.query(
        `INSERT INTO oauth_clients (client_id, client_name, redirect_uris, token_endpoint_auth_method, client_secret_hash)
         VALUES ('probe3', 'p', '[]', 'none', 'h')`,
      ),
    ).rejects.toThrow(/oauth_clients_secret_consistency_check/)
    // valid confidential row, then clean up
    await ownerPool.query(
      `INSERT INTO oauth_clients (client_id, client_name, redirect_uris, token_endpoint_auth_method, client_secret_hash)
       VALUES ('probe4', 'p', '[]', 'client_secret_post', 'hash')`,
    )
    await ownerPool.query(`DELETE FROM oauth_clients WHERE client_id LIKE 'probe%'`)
  })

  it('oauth_clients defaults DCR and accepts only known registration methods (0027)', async () => {
    const inserted = await ownerPool.query(
      `INSERT INTO oauth_clients (client_id, client_name, redirect_uris)
       VALUES ('probe-registration-default', 'p', '[]')
       RETURNING registration_method`,
    )
    expect(inserted.rows[0].registration_method).toBe('dynamic_registration')
    await expect(
      ownerPool.query(
        `INSERT INTO oauth_clients
           (client_id, client_name, redirect_uris, registration_method)
         VALUES ('probe-registration-invalid', 'p', '[]', 'unknown')`,
      ),
    ).rejects.toThrow(/oauth_clients_registration_method_check/)
    await ownerPool.query(`DELETE FROM oauth_clients WHERE client_id LIKE 'probe-registration-%'`)
  })

  it('memories.last_reviewed_at is a nullable timestamptz with no default (0041, issue #218)', async () => {
    const r = await ownerPool.query(
      `SELECT data_type, is_nullable, column_default FROM information_schema.columns
       WHERE table_name = 'memories' AND column_name = 'last_reviewed_at'`,
    )
    expect(r.rows).toEqual([
      { data_type: 'timestamp with time zone', is_nullable: 'YES', column_default: null },
    ])
    const check = await ownerPool.query(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
       WHERE conname = 'memory_events_kind_check'`,
    )
    expect(check.rows[0]?.def).toContain("'reaffirm'::text")
  })

  it('HNSW index exists on memories.embedding', async () => {
    const r = await ownerPool.query(
      `SELECT count(*) AS n FROM pg_indexes
       WHERE tablename = 'memories' AND indexdef LIKE '%hnsw%'`,
    )
    expect(Number(r.rows[0].n)).toBe(1)
  })

  it('auth resolvers: SECURITY DEFINER, EXECUTE denied to PUBLIC, granted to one role', async () => {
    // ACLs inspected via aclexplode (review): prosecdef alone would
    // pass a resolver left PUBLIC-executable. NULL proacl = default privs
    // (PUBLIC may execute) — the LEFT JOIN + bool_or makes that fail too.
    const r = await ownerPool.query(
      `SELECT p.proname,
              p.prosecdef,
              coalesce(bool_or(a.grantee = 0), false) AS public_exec,
              coalesce(bool_or(pg_get_userbyid(a.grantee) = 'app_user'), false) AS app_exec,
              coalesce(bool_or(pg_get_userbyid(a.grantee) = 'app_operator'), false) AS operator_exec
       FROM pg_proc p
       LEFT JOIN LATERAL aclexplode(p.proacl) a ON a.privilege_type = 'EXECUTE'
       WHERE p.proname LIKE 'auth\\_%'
       GROUP BY p.proname, p.prosecdef`,
    )
    // The 4 credential resolvers (0003) + auth_client_has_grants, the GC's
    // tenant-less token/code existence check (0014) + auth_consume_password_reset_token
    // (0015) + auth_reset_password & auth_peek_reset_token (0016) +
    // auth_verify_email & auth_peek_email_verification_token (0017) +
    // auth_create_unverified_signup & auth_retry_unverified_signup (0018) +
    // auth_resend_email_verification (0021) + auth_revoke_actor_oauth_tokens
    // (0049) + auth_revoke_login_grants (0054) + auth_purge_expired_oauth_codes
    // (0055) + auth_lock_collectable_client_codes (0057) + the four
    // account_grants functions (0058: list, grant, withdraw, drop) +
    // auth_list_account_logins (0062): all SECURITY DEFINER, PUBLIC-revoked and
    // app_user-granted, except grant and withdraw, which are app_operator's.
    const operatorOnly = ['auth_grant_account', 'auth_withdraw_account']
    expect(r.rows).toHaveLength(22)
    for (const row of r.rows) {
      expect(row.prosecdef, `${row.proname} SECURITY DEFINER`).toBe(true)
      expect(row.public_exec, `${row.proname} must not be PUBLIC-executable`).toBe(false)
      const operator = operatorOnly.includes(row.proname)
      expect(row.app_exec, `${row.proname} executable by app_user`).toBe(!operator)
      expect(row.operator_exec, `${row.proname} executable by app_operator`).toBe(operator)
    }
  })
})
