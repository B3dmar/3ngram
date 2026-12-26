// SPDX-License-Identifier: Apache-2.0
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  actorKindSchema,
  agentSessionSourceSchema,
  commitmentStatusSchema,
  edgeTypeSchema,
  eventKindSchema,
  factBasisSchema,
  judgmentModeSchema,
  MAX_ACCOUNT_GRANT_LABEL_LENGTH,
  MAX_RESOLUTION_REASON_LENGTH,
  memoryStatusSchema,
  memoryTypeSchema,
  oauthClientRegistrationMethodSchema,
  PROBABILITY_BOUNDS,
  proposalStatusSchema,
  RETENTION_ACTIONS_WITH_RELATED,
  retentionActionSchema,
  retentionProposalStatusSchema,
  retrievalScopePolicyScopeRequirements,
  tokenEndpointAuthMethodSchema,
  writeScopeModeSchema,
  writeScopePolicyScopeRequirements,
} from '@3ngram/schema'
import { describe, expect, it } from 'vitest'

const initSql = readFileSync(join(import.meta.dirname, '../migrations/0000_init.sql'), 'utf8')
const resolversSql = readFileSync(
  join(import.meta.dirname, '../migrations/0003_auth_resolvers.sql'),
  'utf8',
)
const clientAuthSql = readFileSync(
  join(import.meta.dirname, '../migrations/0005_client_auth_constraints.sql'),
  'utf8',
)
const clientRegistrationMethodSql = readFileSync(
  join(import.meta.dirname, '../migrations/0027_cimd_clients.sql'),
  'utf8',
)
// 0015 adds password_reset_tokens (RLS-enabled, tenant_isolation policy) + the
// SECURITY DEFINER auth_consume_password_reset_token resolver —
// fold it into the corpus so the new policy/RLS/REVOKE are drift-checked.
const passwordResetSql = readFileSync(
  join(import.meta.dirname, '../migrations/0015_password_reset_tokens.sql'),
  'utf8',
)
// 0016 adds the atomic, per-user-serialized auth_reset_password resolver (issue
//  takeover fix) — fold it in so its SECURITY DEFINER hygiene, advisory-lock
// serialization, sibling-burn, and REVOKE are drift-checked.
const passwordResetAtomicSql = readFileSync(
  join(import.meta.dirname, '../migrations/0016_password_reset_atomic.sql'),
  'utf8',
)
// 0017 adds public-signup email verification tokens and their atomic consume +
// peek resolvers. Fold it in so RLS and SECURITY DEFINER hygiene
// are drift-checked with the other pre-tenant auth paths.
const emailVerificationSql = readFileSync(
  join(import.meta.dirname, '../migrations/0017_luxuriant_thunderball.sql'),
  'utf8',
)
// 0018 hardens self-serve signup token issuance: initial user creation and
// duplicate retries mint verification tokens atomically with their user writes.
const unverifiedSignupRetrySql = readFileSync(
  join(import.meta.dirname, '../migrations/0018_unverified_signup_retry.sql'),
  'utf8',
)
// 0019 binds verification tokens to a client-held proof so a mailbox-only click
// cannot activate a password chosen by a different requester.
const signupClientProofSql = readFileSync(
  join(import.meta.dirname, '../migrations/0019_signup_client_proof.sql'),
  'utf8',
)
// 0028/0029 tenant-isolation hardening: FORCE RLS on the withTenant()-only
// tenant-data tables and add the audit_log policy — fold both into the corpus
// so the hardening is drift-checked alongside the policies it strengthens.
const forceRlsSql = readFileSync(
  join(import.meta.dirname, '../migrations/0028_force_tenant_rls.sql'),
  'utf8',
)
const auditRlsSql = readFileSync(
  join(import.meta.dirname, '../migrations/0029_audit_log_rls.sql'),
  'utf8',
)
const retrievalPolicySql = readFileSync(
  join(import.meta.dirname, '../migrations/0030_user_retrieval_policy.sql'),
  'utf8',
)
// 0031 stages extracted facts for human review before they reach `facts` —
// fold it in so its composite FK, open-proposal uniqueness, generated status
// CHECK, and tenant policy are drift-checked like the shipped memory tables.
const factProposalsSql = readFileSync(
  join(import.meta.dirname, '../migrations/0031_fact_proposals.sql'),
  'utf8',
)
const agentSessionsSql = readFileSync(
  join(import.meta.dirname, '../migrations/0032_agent_sessions.sql'),
  'utf8',
)
// 0033 indexes the closer's candidate scan — the exact OPPOSITE predicate to
// 0032's lease index, which is why that one cannot serve it.
const sessionCloserIndexSql = readFileSync(
  join(import.meta.dirname, '../migrations/0033_session_closer_index.sql'),
  'utf8',
)
// 0039 adds the write-scope policy (issue #235), the write-side twin of 0030.
const writeScopePolicySql = readFileSync(
  join(import.meta.dirname, '../migrations/0039_user_write_scope_policy.sql'),
  'utf8',
)
// 0043 adds the judgment opt-in (issue #225).
const judgmentPolicySql = readFileSync(
  join(import.meta.dirname, '../migrations/0043_user_judgment_policy.sql'),
  'utf8',
)
// 0044 adds the closer's resolution proposals (issue #229).
const resolutionProposalsSql = readFileSync(
  join(import.meta.dirname, '../migrations/0044_resolution_proposals.sql'),
  'utf8',
)
// 0045 adds the forgetting pass's retention proposals (docs/concepts/forgetting-pass.mdx).
const retentionProposalsSql = readFileSync(
  join(import.meta.dirname, '../migrations/0045_retention_proposals.sql'),
  'utf8',
)
// 0040 adds the commitment's latest-transition reason (issue #234).
const resolutionReasonSql = readFileSync(
  join(import.meta.dirname, '../migrations/0040_commitment_resolution_reason.sql'),
  'utf8',
)
// 0041 adds the reaffirm review stamp and the 'reaffirm' event kind (issue #218).
const reviewStampSql = readFileSync(
  join(import.meta.dirname, '../migrations/0041_memory_last_reviewed_at.sql'),
  'utf8',
)
// 0042 adds the rate-limiter-flexible counter table (#315).
const rateLimitsSql = readFileSync(
  join(import.meta.dirname, '../migrations/0042_rate_limits.sql'),
  'utf8',
)
// 0058 adds the account grants a deployment's consent hook reads (issue #639).
const accountGrantsSql = readFileSync(
  join(import.meta.dirname, '../migrations/0058_account_grants.sql'),
  'utf8',
)
// 0062 adds the reverse list the data export reads (issue #653).
const accountLoginsSql = readFileSync(
  join(import.meta.dirname, '../migrations/0062_list_account_logins.sql'),
  'utf8',
)
const drizzleConfig = readFileSync(join(import.meta.dirname, '../drizzle.config.ts'), 'utf8')
const retrievalPolicySnapshot = JSON.parse(
  readFileSync(join(import.meta.dirname, '../migrations/meta/0030_snapshot.json'), 'utf8'),
) as { tables: Record<string, unknown> }
// Drift corpus = EVERY migration, enumerated dynamically. Previously this was a
// hand-curated concatenation of ~10 named files; a new tenant table shipped in a
// migration nobody remembered to add to that list would slip past the RLS/policy
// invariants below. Globbing the whole migrations directory closes that gap: any
// *.sql that enables RLS without a matching tenant_isolation policy now fails the
// suite automatically.
const migrationsDir = join(import.meta.dirname, '../migrations')
const migrationFiles = readdirSync(migrationsDir)
  .filter((f) => f.endsWith('.sql'))
  .sort()
const allMigrations = migrationFiles
  .map((f) => readFileSync(join(migrationsDir, f), 'utf8'))
  .join('\n')
const rolesSql = readFileSync(join(import.meta.dirname, '../provision-roles.sql'), 'utf8')

/** Tables named in `ALTER TABLE "x" <verb> ROW LEVEL SECURITY` across all migrations. */
function tablesWith(verb: 'ENABLE' | 'FORCE'): Set<string> {
  const re = new RegExp(`ALTER TABLE "([^"]+)" ${verb} ROW LEVEL SECURITY`, 'g')
  return new Set([...allMigrations.matchAll(re)].flatMap((m) => (m[1] === undefined ? [] : [m[1]])))
}

/** Tables carrying a `CREATE POLICY "tenant_isolation" ON "x"` across all migrations. */
function tablesWithTenantPolicy(): Set<string> {
  return new Set(
    [...allMigrations.matchAll(/CREATE POLICY "tenant_isolation" ON "([^"]+)"/g)].flatMap((m) =>
      m[1] === undefined ? [] : [m[1]],
    ),
  )
}

describe('0000_init.sql ↔ @3ngram/schema drift', () => {
  it('every enum value appears in its generated CHECK constraint', () => {
    const allValues = [
      ...memoryTypeSchema.options,
      ...memoryStatusSchema.options,
      ...edgeTypeSchema.options,
      ...eventKindSchema.options,
      ...actorKindSchema.options,
      ...commitmentStatusSchema.options,
      ...proposalStatusSchema.options,
      ...tokenEndpointAuthMethodSchema.options,
      ...agentSessionSourceSchema.options,
    ]
    for (const v of allValues) {
      expect(allMigrations, `enum value '${v}' missing from generated CHECKs`).toContain(`'${v}'`)
    }
  })

  it('every RLS policy carries the NULLIF guard (S3 finding 1)', () => {
    const policies = allMigrations.match(/CREATE POLICY "tenant_isolation"[^;]+;/g) ?? []
    expect(policies.length).toBeGreaterThan(0)
    for (const p of policies) {
      expect(p).toContain(`NULLIF(current_setting('app.user_id', true), '')::uuid`)
    }
  })

  it('every RLS-enabled table has a tenant_isolation policy (dynamic drift corpus)', () => {
    // The expected set is DERIVED from the migrations, not hardcoded: whatever
    // tables enable RLS must each carry a tenant_isolation policy, and no policy
    // may reference a table that never enabled RLS. A new tenant table shipped
    // with ENABLE ROW LEVEL SECURITY but no policy (or vice versa) fails here,
    // regardless of which migration file introduced it.
    const enabled = [...tablesWith('ENABLE')].sort()
    const policied = [...tablesWithTenantPolicy()].sort()
    expect(enabled.length).toBeGreaterThan(0)
    expect(policied).toEqual(enabled)
  })

  it('every FORCE-protected table also enables RLS and has a policy', () => {
    // FORCE without ENABLE + policy is meaningless. Derived from the migrations
    // so a future FORCE on a new table is checked without editing this test.
    const enabled = tablesWith('ENABLE')
    const policied = tablesWithTenantPolicy()
    const forced = [...tablesWith('FORCE')].sort()
    expect(forced.length).toBeGreaterThan(0)
    for (const t of forced) {
      expect(enabled.has(t), `${t} is FORCEd but never ENABLEd RLS`).toBe(true)
      expect(policied.has(t), `${t} is FORCEd but has no tenant_isolation policy`).toBe(true)
    }
  })

  it('user-owned identity tables are RLS-enabled (PR #22 review)', () => {
    for (const t of [
      'user_sessions',
      'api_keys',
      'oauth_codes',
      'oauth_tokens',
      'password_reset_tokens',
      'email_verification_tokens',
    ]) {
      expect(allMigrations).toContain(`ALTER TABLE "${t}" ENABLE ROW LEVEL SECURITY`)
    }
  })

  it('cross-tenant references are unrepresentable: composite (user_id, id) FKs', () => {
    expect(initSql).toContain(
      '("user_id","from_id") REFERENCES "public"."memories"("user_id","id")',
    )
    expect(initSql).toContain('("user_id","to_id") REFERENCES "public"."memories"("user_id","id")')
    expect(initSql).toContain(
      '("user_id","memory_id") REFERENCES "public"."memories"("user_id","id")',
    )
  })

  it('edge uniqueness and no-self-edge are constraints, not conventions', () => {
    expect(initSql).toMatch(/memory_edges_unique_idx.*user_id.*from_id.*to_id.*edge_type/)
    expect(initSql).toContain('"memory_edges"."from_id" <> "memory_edges"."to_id"')
  })

  it('bi-temporal validity CHECKs exist on memories and facts', () => {
    const validity = initSql.match(/"valid_to" IS NULL OR .*"valid_from" <= .*"valid_to"/g) ?? []
    expect(validity.length).toBe(2)
  })
})

describe('oauth_clients constraints (0005, PR #53 review)', () => {
  it('auth-method CHECK is generated from the schema enum', () => {
    for (const m of tokenEndpointAuthMethodSchema.options) {
      expect(clientAuthSql).toContain(`'${m}'`)
    }
    expect(clientAuthSql).toContain('oauth_clients_auth_method_check')
  })
  it('secret-consistency CHECK ties confidential methods to a present hash', () => {
    expect(clientAuthSql).toContain('oauth_clients_secret_consistency_check')
    expect(clientAuthSql).toMatch(/= 'none' AND .*client_secret_hash.* IS NULL/)
    expect(clientAuthSql).toMatch(/<> 'none' AND .*client_secret_hash.* IS NOT NULL/)
  })
})

describe('oauth_clients registration method (0027)', () => {
  it('is generated from the schema enum without removing platform tables', () => {
    for (const method of oauthClientRegistrationMethodSchema.options) {
      expect(clientRegistrationMethodSql).toContain(`'${method}'`)
    }
    expect(clientRegistrationMethodSql).toContain('oauth_clients_registration_method_check')
    expect(clientRegistrationMethodSql).not.toMatch(/DROP (TABLE|POLICY)/)
  })
})

describe('pre-tenant auth resolvers (0003)', () => {
  const fns = [
    'auth_resolve_session',
    'auth_resolve_api_key',
    'auth_resolve_oauth_token',
    'auth_consume_oauth_code',
  ]

  it('every resolver is SECURITY DEFINER with a pinned search_path', () => {
    const defs = resolversSql.match(/CREATE OR REPLACE FUNCTION[^$]+\$\$/g) ?? []
    expect(defs.length).toBe(4)
    for (const d of defs) {
      expect(d).toContain('SECURITY DEFINER')
      expect(d).toContain('SET search_path = public, pg_temp')
    }
  })

  it('EXECUTE is revoked from PUBLIC in the migration and granted in provision-roles', () => {
    for (const f of fns) {
      expect(resolversSql).toContain(`REVOKE ALL ON FUNCTION ${f}(text) FROM PUBLIC`)
      expect(rolesSql).toContain(`GRANT EXECUTE ON FUNCTION ${f}(text) TO app_user`)
    }
  })
})

describe('password-reset consume resolver (0015, issue #267)', () => {
  const fn = 'auth_consume_password_reset_token'

  it('is SECURITY DEFINER with a pinned search_path and atomic single-use guard', () => {
    expect(passwordResetSql).toContain(`CREATE OR REPLACE FUNCTION ${fn}(p_token_hash text)`)
    expect(passwordResetSql).toContain('SECURITY DEFINER')
    expect(passwordResetSql).toContain('SET search_path = public, pg_temp')
    // single-use + expiry guard: only an unconsumed, unexpired token wins
    expect(passwordResetSql).toMatch(/consumed_at IS NULL AND expires_at > now\(\)/)
  })

  it('REVOKEs EXECUTE from PUBLIC in the migration; the grant lives in provision-roles', () => {
    expect(passwordResetSql).toContain(`REVOKE ALL ON FUNCTION ${fn}(text) FROM PUBLIC`)
    // fresh-install lesson: the GRANT must NOT be in the migration —
    // it would abort a fresh self-host where app_user does not exist yet.
    expect(passwordResetSql).not.toContain('GRANT EXECUTE')
    expect(rolesSql).toContain(`GRANT EXECUTE ON FUNCTION ${fn}(text) TO app_user`)
  })
})

describe('password-reset atomic resolver (0016, issue #267 takeover fix)', () => {
  const fn = 'auth_reset_password'

  it('is SECURITY DEFINER with a pinned search_path', () => {
    expect(passwordResetAtomicSql).toContain(
      `CREATE OR REPLACE FUNCTION ${fn}(p_token_hash text, p_new_password_hash text)`,
    )
    expect(passwordResetAtomicSql).toContain('SECURITY DEFINER')
    expect(passwordResetAtomicSql).toContain('SET search_path = public, pg_temp')
  })

  it('serializes per user and consumes the token under the lock', () => {
    // advisory xact lock keyed per user (two-arg form: private namespace + uid)
    expect(passwordResetAtomicSql).toMatch(
      /pg_advisory_xact_lock\(hashtext\('auth_reset_password'\), hashtext\(v_user_id::text\)\)/,
    )
    // single-use + expiry guard mirrors the consume resolver
    expect(passwordResetAtomicSql).toMatch(/consumed_at IS NULL AND expires_at > now\(\)/)
  })

  it('burns ALL sibling tokens and revokes ALL sessions in the same tx', () => {
    expect(passwordResetAtomicSql).toMatch(
      /DELETE FROM user_sessions s WHERE s\.user_id = v_user_id/,
    )
    expect(passwordResetAtomicSql).toMatch(
      /UPDATE password_reset_tokens t\s+SET consumed_at = now\(\)\s+WHERE t\.user_id = v_user_id AND t\.consumed_at IS NULL/,
    )
  })

  it('REVOKEs EXECUTE from PUBLIC in the migration; the grant lives in provision-roles', () => {
    expect(passwordResetAtomicSql).toContain(`REVOKE ALL ON FUNCTION ${fn}(text, text) FROM PUBLIC`)
    // fresh-install lesson: the GRANT must NOT be in the migration.
    expect(passwordResetAtomicSql).not.toContain('GRANT EXECUTE')
    expect(rolesSql).toContain(`GRANT EXECUTE ON FUNCTION ${fn}(text, text) TO app_user`)
  })

  it('ships a read-only peek resolver (DoS hardening) revoked + granted the same way', () => {
    const peek = 'auth_peek_reset_token'
    expect(passwordResetAtomicSql).toContain(
      `CREATE OR REPLACE FUNCTION ${peek}(p_token_hash text)`,
    )
    expect(passwordResetAtomicSql).toContain('SECURITY DEFINER')
    expect(passwordResetAtomicSql).toContain('SET search_path = public, pg_temp')
    // read-only: STABLE, a bare SELECT, and no UPDATE/consume of the token
    expect(passwordResetAtomicSql).toMatch(
      /CREATE OR REPLACE FUNCTION auth_peek_reset_token[\s\S]*?STABLE/,
    )
    expect(passwordResetAtomicSql).toContain(`REVOKE ALL ON FUNCTION ${peek}(text) FROM PUBLIC`)
    expect(rolesSql).toContain(`GRANT EXECUTE ON FUNCTION ${peek}(text) TO app_user`)
  })
})

describe('email verification atomic resolver (0017, issue #349 public signup)', () => {
  const verify = 'auth_verify_email'
  const peek = 'auth_peek_email_verification_token'

  it('adds the RLS-owned token table and backfills existing users as verified', () => {
    expect(emailVerificationSql).toContain('CREATE TABLE "email_verification_tokens"')
    expect(emailVerificationSql).toContain(
      'ALTER TABLE "email_verification_tokens" ENABLE ROW LEVEL SECURITY',
    )
    expect(emailVerificationSql).toContain('ALTER TABLE "users" ADD COLUMN "email_verified_at"')
    expect(emailVerificationSql).toContain(
      'UPDATE "users" SET "email_verified_at" = "created_at" WHERE "email_verified_at" IS NULL',
    )
  })

  it('verify resolver is SECURITY DEFINER with a pinned search_path', () => {
    expect(emailVerificationSql).toContain(
      `CREATE OR REPLACE FUNCTION ${verify}(p_token_hash text)`,
    )
    expect(emailVerificationSql).toContain('SECURITY DEFINER')
    expect(emailVerificationSql).toContain('SET search_path = public, pg_temp')
  })

  it('serializes per user, consumes under the lock, marks verified, and burns siblings', () => {
    expect(emailVerificationSql).toMatch(
      /pg_advisory_xact_lock\(hashtext\('auth_verify_email'\), hashtext\(v_user_id::text\)\)/,
    )
    expect(emailVerificationSql).toMatch(/consumed_at IS NULL AND expires_at > now\(\)/)
    expect(emailVerificationSql).toMatch(
      /SET email_verified_at = COALESCE\(email_verified_at, now\(\)\), updated_at = now\(\)/,
    )
    expect(emailVerificationSql).toMatch(
      /UPDATE email_verification_tokens t\s+SET consumed_at = now\(\)\s+WHERE t\.user_id = v_user_id AND t\.consumed_at IS NULL/,
    )
  })

  it('ships a read-only peek resolver and keeps grants out of the migration', () => {
    expect(emailVerificationSql).toContain(`CREATE OR REPLACE FUNCTION ${peek}(p_token_hash text)`)
    expect(emailVerificationSql).toMatch(
      /CREATE OR REPLACE FUNCTION auth_peek_email_verification_token[\s\S]*?STABLE/,
    )
    expect(emailVerificationSql).toContain(`REVOKE ALL ON FUNCTION ${peek}(text) FROM PUBLIC`)
    expect(emailVerificationSql).toContain(`REVOKE ALL ON FUNCTION ${verify}(text) FROM PUBLIC`)
    expect(emailVerificationSql).not.toContain('GRANT EXECUTE')
    expect(signupClientProofSql).toContain(`REVOKE ALL ON FUNCTION ${peek}(text, text) FROM PUBLIC`)
    expect(signupClientProofSql).toContain(
      `REVOKE ALL ON FUNCTION ${verify}(text, text) FROM PUBLIC`,
    )
    expect(rolesSql).toContain(`GRANT EXECUTE ON FUNCTION ${peek}(text, text) TO app_user`)
    expect(rolesSql).toContain(`GRANT EXECUTE ON FUNCTION ${verify}(text, text) TO app_user`)
  })
})

describe('signup token issuance resolvers (0018, PR #356 P1)', () => {
  const create = 'auth_create_unverified_signup'
  const retry = 'auth_retry_unverified_signup'

  it('creates both SECURITY DEFINER functions with pinned search_path', () => {
    expect(unverifiedSignupRetrySql).toContain(
      `CREATE OR REPLACE FUNCTION ${create}(\n  p_email text,`,
    )
    expect(unverifiedSignupRetrySql).toContain(
      `CREATE OR REPLACE FUNCTION ${retry}(\n  p_user_id uuid,`,
    )
    const defs = unverifiedSignupRetrySql.match(/CREATE OR REPLACE FUNCTION auth_[^$]+\$\$/g) ?? []
    expect(defs).toHaveLength(2)
    for (const d of defs) {
      expect(d).toContain('SECURITY DEFINER')
      expect(d).toContain('SET search_path = public, pg_temp')
    }
  })

  it('initial signup inserts the user and first token in one resolver', () => {
    expect(unverifiedSignupRetrySql).toMatch(
      /INSERT INTO users \(email, password_hash, email_verified_at\)/,
    )
    expect(unverifiedSignupRetrySql).toMatch(
      /INSERT INTO email_verification_tokens \(user_id, token_hash, expires_at\)\s+VALUES \(v_user_id, p_token_hash, p_expires_at\)/,
    )
  })

  it('retry serializes with verification, CASes the password, burns stale links, and mints fresh', () => {
    expect(unverifiedSignupRetrySql).toMatch(
      /pg_advisory_xact_lock\(hashtext\('auth_verify_email'\), hashtext\(p_user_id::text\)\)/,
    )
    expect(unverifiedSignupRetrySql).toMatch(/u\.password_hash = p_expected_password_hash/)
    expect(unverifiedSignupRetrySql).toMatch(/u\.email_verified_at IS NULL/)
    expect(unverifiedSignupRetrySql).toMatch(
      /UPDATE email_verification_tokens t\s+SET consumed_at = now\(\)\s+WHERE t\.user_id = p_user_id AND t\.consumed_at IS NULL/,
    )
    expect(unverifiedSignupRetrySql).toMatch(
      /INSERT INTO email_verification_tokens \(user_id, token_hash, expires_at\)\s+VALUES \(p_user_id, p_token_hash, p_expires_at\)/,
    )
  })

  it('REVOKEs EXECUTE from PUBLIC in the migration; grants live in provision-roles', () => {
    expect(unverifiedSignupRetrySql).toContain(
      `REVOKE ALL ON FUNCTION ${create}(text, text, text, timestamp with time zone) FROM PUBLIC`,
    )
    expect(unverifiedSignupRetrySql).toContain(
      `REVOKE ALL ON FUNCTION ${retry}(uuid, text, text, text, timestamp with time zone) FROM PUBLIC`,
    )
    expect(unverifiedSignupRetrySql).not.toContain('GRANT EXECUTE')
    expect(signupClientProofSql).toContain(
      `REVOKE ALL ON FUNCTION ${create}(text, text, text, text, timestamp with time zone) FROM PUBLIC`,
    )
    expect(signupClientProofSql).toContain(
      `REVOKE ALL ON FUNCTION ${retry}(uuid, text, text, text, text, timestamp with time zone) FROM PUBLIC`,
    )
    expect(rolesSql).toContain(
      `GRANT EXECUTE ON FUNCTION ${create}(text, text, text, text, timestamp with time zone) TO app_user`,
    )
    expect(rolesSql).toContain(
      `GRANT EXECUTE ON FUNCTION ${retry}(uuid, text, text, text, text, timestamp with time zone) TO app_user`,
    )
  })
})

describe('signup verification client proof binding (0019, PR #356 P2)', () => {
  it('adds a mandatory SHA-256 client proof hash to verification tokens', () => {
    expect(signupClientProofSql).toContain(
      'ALTER TABLE "email_verification_tokens" ADD COLUMN "client_proof_hash" text',
    )
    expect(signupClientProofSql).toContain(
      'ALTER TABLE "email_verification_tokens" ALTER COLUMN "client_proof_hash" SET NOT NULL',
    )
    expect(signupClientProofSql).toContain(
      `"email_verification_tokens_client_proof_hash_check" CHECK ("email_verification_tokens"."client_proof_hash" ~ '^[0-9a-f]{64}$')`,
    )
  })

  it('drops the token-only verifier functions so proof is required', () => {
    expect(signupClientProofSql).toContain(
      'DROP FUNCTION IF EXISTS auth_peek_email_verification_token(text)',
    )
    expect(signupClientProofSql).toContain('DROP FUNCTION IF EXISTS auth_verify_email(text)')
    expect(signupClientProofSql).toContain(
      'DROP FUNCTION IF EXISTS auth_create_unverified_signup(text, text, text, timestamp with time zone)',
    )
    expect(signupClientProofSql).toContain(
      'DROP FUNCTION IF EXISTS auth_retry_unverified_signup(uuid, text, text, text, timestamp with time zone)',
    )
  })

  it('requires client proof in peek and atomic verify lookup paths', () => {
    expect(signupClientProofSql).toContain(
      'CREATE OR REPLACE FUNCTION auth_peek_email_verification_token(\n  p_token_hash text,\n  p_client_proof_hash text',
    )
    expect(signupClientProofSql).toContain(
      'CREATE OR REPLACE FUNCTION auth_verify_email(\n  p_token_hash text,\n  p_client_proof_hash text',
    )
    expect(signupClientProofSql).toMatch(
      /t\.token_hash = p_token_hash[\s\S]*t\.client_proof_hash = p_client_proof_hash/,
    )
    expect(signupClientProofSql).toMatch(
      /token_hash = p_token_hash[\s\S]*client_proof_hash = p_client_proof_hash[\s\S]*consumed_at IS NULL/,
    )
  })

  it('stores client proof hash atomically with initial and retry signup tokens', () => {
    expect(signupClientProofSql).toContain('p_client_proof_hash text')
    expect(signupClientProofSql).toMatch(
      /INSERT INTO email_verification_tokens \(user_id, token_hash, client_proof_hash, expires_at\)\s+VALUES \(v_user_id, p_token_hash, p_client_proof_hash, p_expires_at\)/,
    )
    expect(signupClientProofSql).toMatch(
      /INSERT INTO email_verification_tokens \(user_id, token_hash, client_proof_hash, expires_at\)\s+VALUES \(p_user_id, p_token_hash, p_client_proof_hash, p_expires_at\)/,
    )
  })
})

describe('tenant-isolation hardening (0028/0029)', () => {
  const forcedTables = [
    'commitments',
    'consolidation_proposals',
    'facts',
    'memories',
    'memory_edges',
    'memory_events',
    'scopes',
    'llm_usage',
    'user_budgets',
    'budget_reservations',
    'subscriptions',
    'user_profile_attributes',
  ]
  const resolverTables = [
    'api_keys',
    'oauth_codes',
    'oauth_tokens',
    'user_sessions',
    'password_reset_tokens',
    'email_verification_tokens',
  ]

  it('FORCEs RLS on every withTenant()-only tenant-data table', () => {
    for (const t of forcedTables) {
      expect(forceRlsSql).toContain(`ALTER TABLE "${t}" FORCE ROW LEVEL SECURITY`)
    }
  })

  it('does NOT force the auth/token tables the SECURITY DEFINER resolvers read tenant-less', () => {
    for (const t of resolverTables) {
      expect(forceRlsSql).not.toContain(`ALTER TABLE "${t}" FORCE ROW LEVEL SECURITY`)
    }
  })

  it('audit_log gains RLS with a tenant-less-aware policy (system inserts keep working)', () => {
    expect(auditRlsSql).toContain('ALTER TABLE "audit_log" ENABLE ROW LEVEL SECURITY')
    // the tenant-less escape hatch getAdminDb() (audit-log.ts) depends on:
    expect(auditRlsSql).toContain(
      `NULLIF(current_setting('app.user_id', true), '') IS NULL OR user_id = NULLIF(current_setting('app.user_id', true), '')::uuid`,
    )
    expect(auditRlsSql).not.toMatch(/DROP (TABLE|POLICY)/)
    expect(auditRlsSql).not.toContain('FORCE ROW LEVEL SECURITY')
  })

  it('provisioning re-asserts NOBYPASSRLS unconditionally on the runtime role', () => {
    expect(rolesSql).toContain('ALTER ROLE app_user NOBYPASSRLS;')
  })
})

describe('retrieval policy migration generation (0030)', () => {
  it('derives every scope-consistency branch from the schema-owned rules', () => {
    for (const [mode, requirement] of Object.entries(retrievalScopePolicyScopeRequirements)) {
      const nullability = requirement === 'required' ? 'IS NOT NULL' : 'IS NULL'
      expect(retrievalPolicySql).toContain(
        `"user_retrieval_policy"."mode" = '${mode}' AND "user_retrieval_policy"."default_scope" ${nullability}`,
      )
    }
  })

  it('excludes platform billing tables without emitting destructive SQL', () => {
    expect(drizzleConfig).toContain("tablesFilter: ['!stripe_events', '!subscriptions']")
    expect(retrievalPolicySnapshot.tables).not.toHaveProperty('public.stripe_events')
    expect(retrievalPolicySnapshot.tables).not.toHaveProperty('public.subscriptions')
    expect(retrievalPolicySql).not.toMatch(/DROP TABLE.*(?:stripe_events|subscriptions)/)
  })
})

describe('fact proposals staging table (0031)', () => {
  it('references the source memory through a tenant-qualified composite FK', () => {
    expect(factProposalsSql).toContain(
      '"fact_proposals_memory_fk" FOREIGN KEY ("user_id","memory_id") REFERENCES "public"."memories"("user_id","id") ON DELETE cascade',
    )
  })

  it('constrains one OPEN proposal per candidate fact, re-proposal after rejection allowed', () => {
    // The eventual insert path's ON CONFLICT target must byte-mirror this
    // column list, the md5 expression, and the predicate, so all three are
    // pinned here. value is digested rather than indexed verbatim: it is
    // unbounded text, and a long multi-byte value would otherwise exceed
    // btree's ~2704-byte tuple limit and fail a legitimate insert.
    expect(factProposalsSql).toContain(
      'CREATE UNIQUE INDEX "fact_proposals_open_idx" ON "fact_proposals" USING btree ("user_id","memory_id","subject","predicate",md5("value")) WHERE status = \'proposed\'',
    )
  })

  it('rejects a validity window that ends but never begins', () => {
    // valid_from is nullable here (an extractor often cannot date a claim), so
    // the plain facts-style CHECK would evaluate to NULL — a PASS — for
    // valid_from NULL with valid_to set. facts cannot represent that row, so
    // the proposal must not accept it and defer the failure to accept time.
    expect(factProposalsSql).toContain(
      '"fact_proposals_validity_check" CHECK ("fact_proposals"."valid_to" IS NULL OR ("fact_proposals"."valid_from" IS NOT NULL AND "fact_proposals"."valid_from" <= "fact_proposals"."valid_to"))',
    )
  })

  it('generates the status CHECK from the schema enum', () => {
    for (const s of proposalStatusSchema.options) {
      expect(factProposalsSql, `status '${s}' missing from the generated CHECK`).toContain(`'${s}'`)
    }
    expect(factProposalsSql).toContain('fact_proposals_status_check')
  })

  it('carries the NULLIF-guarded tenant policy with FORCE (0028 precedent)', () => {
    expect(factProposalsSql).toContain('CREATE POLICY "tenant_isolation" ON "fact_proposals"')
    expect(factProposalsSql).toContain(`NULLIF(current_setting('app.user_id', true), '')::uuid`)
    expect(factProposalsSql).toContain('ALTER TABLE "fact_proposals" FORCE ROW LEVEL SECURITY')
  })
})

describe('agent_sessions table (0032, issue #166)', () => {
  it('unique natural key is (user_id, agent, session_id)', () => {
    expect(agentSessionsSql).toContain(
      'CONSTRAINT "agent_sessions_natural_key" UNIQUE("user_id","agent","session_id")',
    )
  })

  it('lease index only covers open rows', () => {
    expect(agentSessionsSql).toContain(
      'CREATE INDEX "agent_sessions_lease_idx" ON "agent_sessions" USING btree ("user_id","last_seen_at") WHERE "agent_sessions"."closed_at" IS NULL',
    )
  })

  it('indexes session provenance on (user_id, payload sessionRunId, id)', () => {
    expect(agentSessionsSql).toContain(
      'CREATE INDEX "memory_events_session_idx" ON "memory_events" USING btree ("user_id",("payload"->>\'sessionRunId\'),"id") WHERE "memory_events"."payload"->>\'sessionRunId\' IS NOT NULL',
    )
  })

  it('generates the source CHECK from the schema enum', () => {
    for (const s of agentSessionSourceSchema.options) {
      expect(agentSessionsSql, `source '${s}' missing from CHECK`).toContain(`'${s}'`)
    }
  })

  it('carries the NULLIF-guarded tenant policy with FORCE', () => {
    expect(agentSessionsSql).toContain('CREATE POLICY "tenant_isolation" ON "agent_sessions"')
    expect(agentSessionsSql).toContain(`NULLIF(current_setting('app.user_id', true), '')::uuid`)
    expect(agentSessionsSql).toContain('ALTER TABLE "agent_sessions" FORCE ROW LEVEL SECURITY')
  })

  it('runtime grant is SELECT/INSERT/UPDATE, no DELETE', () => {
    expect(rolesSql).toMatch(
      /GRANT SELECT, INSERT, UPDATE ON memories, memory_edges, commitments, facts, consolidation_proposals, fact_proposals, scopes, agent_sessions/,
    )
    expect(rolesSql).not.toMatch(/GRANT DELETE ON agent_sessions/)
  })
})

describe('write-scope policy table (0039, issue #235)', () => {
  it('derives the mode CHECK and every scope-consistency branch from the schema', () => {
    expect(writeScopePolicySql).toContain(
      `CHECK ("user_write_scope_policy"."mode" IN (${writeScopeModeSchema.options.map((m) => `'${m}'`).join(', ')}))`,
    )
    for (const [mode, requirement] of Object.entries(writeScopePolicyScopeRequirements)) {
      const nullability = requirement === 'required' ? 'IS NOT NULL' : 'IS NULL'
      expect(writeScopePolicySql).toContain(
        `"user_write_scope_policy"."mode" = '${mode}' AND "user_write_scope_policy"."default_scope" ${nullability}`,
      )
    }
  })

  it("defaults to mode 'off' and keys one row per user, cascading with the user", () => {
    expect(writeScopePolicySql).toContain('"user_id" uuid PRIMARY KEY NOT NULL')
    expect(writeScopePolicySql).toContain(`"mode" text DEFAULT 'off' NOT NULL`)
    expect(writeScopePolicySql).toContain(
      'FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade',
    )
  })

  it('carries the NULLIF-guarded tenant policy with FORCE', () => {
    expect(writeScopePolicySql).toContain(
      'ALTER TABLE "user_write_scope_policy" ENABLE ROW LEVEL SECURITY',
    )
    expect(writeScopePolicySql).toContain(
      'CREATE POLICY "tenant_isolation" ON "user_write_scope_policy"',
    )
    expect(writeScopePolicySql).toContain(`NULLIF(current_setting('app.user_id', true), '')::uuid`)
    expect(writeScopePolicySql).toContain(
      'ALTER TABLE "user_write_scope_policy" FORCE ROW LEVEL SECURITY',
    )
    expect(writeScopePolicySql).not.toMatch(/DROP (TABLE|POLICY)/)
  })

  it('runtime grant is SELECT/INSERT/UPDATE, no DELETE', () => {
    expect(rolesSql).toContain(
      'GRANT SELECT, INSERT, UPDATE ON user_write_scope_policy TO app_user;',
    )
    expect(rolesSql).not.toMatch(/DELETE[^\n]*user_write_scope_policy/)
  })
})

describe('commitment resolution reason (0040, issue #234)', () => {
  it('adds one nullable text column, no table and no backfill', () => {
    expect(resolutionReasonSql).toContain(
      'ALTER TABLE "commitments" ADD COLUMN "last_resolution_reason" text;',
    )
    expect(resolutionReasonSql).not.toMatch(/CREATE TABLE|NOT NULL|UPDATE "commitments"/i)
  })

  it('derives the length CHECK from the schema bound', () => {
    expect(resolutionReasonSql).toContain(
      `CONSTRAINT "commitments_last_resolution_reason_length_check" CHECK (char_length("commitments"."last_resolution_reason") BETWEEN 1 AND ${MAX_RESOLUTION_REASON_LENGTH})`,
    )
  })

  it('needs no new grant: the runtime role already UPDATEs commitments', () => {
    expect(rolesSql).toMatch(/GRANT SELECT, INSERT, UPDATE ON memories, memory_edges, commitments,/)
  })
})

describe('reaffirm review stamp (0041, issue #218)', () => {
  it('adds a nullable, default-less column: no rewrite, no backfill', () => {
    expect(reviewStampSql).toContain(
      'ALTER TABLE "memories" ADD COLUMN "last_reviewed_at" timestamp with time zone;',
    )
  })

  it('regenerates the event-kind CHECK from the schema enum, reaffirm included', () => {
    expect(eventKindSchema.options).toContain('reaffirm')
    expect(reviewStampSql).toContain(
      `CHECK ("memory_events"."event_kind" IN (${eventKindSchema.options.map((k) => `'${k}'`).join(', ')}))`,
    )
  })

  it('adds no table and touches no policy', () => {
    expect(reviewStampSql).not.toMatch(/CREATE TABLE|POLICY|ROW LEVEL SECURITY/i)
  })
})

describe('session closer candidate index (0033, issue #166 step 6)', () => {
  it('is user-leading, ordered by closed_at, and partial on CLOSED rows', () => {
    // The lease index (0032) is partial on `closed_at IS NULL`; the closer scans
    // `closed_at IS NOT NULL` and sorts by `closed_at`, so it needs its own.
    expect(sessionCloserIndexSql).toContain(
      'CREATE INDEX "agent_sessions_closer_idx" ON "agent_sessions" USING btree ("user_id","closed_at")',
    )
    expect(sessionCloserIndexSql).toContain('"agent_sessions"."closed_at" IS NOT NULL')
  })

  it('excludes the terminal status, so the index only holds actionable rows', () => {
    expect(sessionCloserIndexSql).toContain(`"agent_sessions"."triage_status" <> 'overflowed'`)
  })

  it('adds no table — the table count is unchanged at 27', () => {
    expect(sessionCloserIndexSql).not.toMatch(/CREATE TABLE/i)
  })
})

describe('rate_limits table (0042, issue #315)', () => {
  it('columns are key, points, expire in the order rlflx INSERTs positionally', () => {
    expect(rateLimitsSql).toMatch(
      /CREATE TABLE "rate_limits" \(\s*"key" varchar\(255\) PRIMARY KEY NOT NULL,\s*"points" integer DEFAULT 0 NOT NULL,\s*"expire" bigint\s*\);/,
    )
  })

  it('is a system table: no RLS anywhere, no GRANT in the migration', () => {
    expect(tablesWith('ENABLE').has('rate_limits')).toBe(false)
    expect(rateLimitsSql).not.toMatch(/GRANT/i)
  })

  it('runtime grant covers the upsert, read and expired-row DELETE', () => {
    expect(rolesSql).toContain('GRANT SELECT, INSERT, UPDATE, DELETE ON rate_limits TO app_user;')
  })
})

describe('account_grants table (0058, issue #639)', () => {
  const fns = [
    'auth_list_account_grants(uuid)',
    'auth_grant_account(uuid, uuid, text)',
    'auth_withdraw_account(uuid, uuid)',
    'auth_drop_account_grants(uuid)',
  ]

  it('keys one row per (login, account), cascading with either user', () => {
    expect(accountGrantsSql).toContain(
      'CONSTRAINT "account_grants_pk" PRIMARY KEY("login_user_id","account_user_id")',
    )
    expect(
      accountGrantsSql.match(/REFERENCES "public"\."users"\("id"\) ON DELETE cascade/g),
    ).toHaveLength(2)
  })

  it('refuses a self-grant and derives the label CHECK from the schema bound', () => {
    expect(accountGrantsSql).toContain(
      'CHECK ("account_grants"."login_user_id" <> "account_grants"."account_user_id")',
    )
    expect(accountGrantsSql).toContain(
      `CHECK (char_length("account_grants"."label") BETWEEN 1 AND ${MAX_ACCOUNT_GRANT_LABEL_LENGTH})`,
    )
  })

  it('is a system table: no RLS, and the runtime role gets no privilege on it', () => {
    expect(tablesWith('ENABLE').has('account_grants')).toBe(false)
    expect(accountGrantsSql).not.toMatch(/GRANT /)
    // No statement may name the table (the function names do not end a word at
    // `account_grants`), and none may grant on every table at once. Comments
    // are dropped first: they mention the table. What a role inherits outside
    // this file is the integration suite's to prove.
    const statements = rolesSql.replace(/^\s*--.*$/gm, '')
    expect(statements).not.toMatch(/\bGRANT\b[^;]*\baccount_grants\b/i)
    expect(statements).not.toMatch(/\bGRANT\b[^;]*\bALL\s+TABLES\b/i)
    expect(statements).not.toMatch(/\bALTER\s+DEFAULT\s+PRIVILEGES\b/i)
  })

  it('revokes EXECUTE from PUBLIC in the migration and grants it in provision-roles', () => {
    for (const fn of fns) {
      expect(accountGrantsSql).toContain(`REVOKE ALL ON FUNCTION ${fn} FROM PUBLIC;`)
      const operatorOnly = /^auth_(grant|withdraw)_account\(/.test(fn)
      const role = operatorOnly ? 'app_operator' : 'app_user'
      expect(rolesSql).toContain(`GRANT EXECUTE ON FUNCTION ${fn} TO ${role};`)
      if (operatorOnly) {
        expect(rolesSql).not.toContain(`GRANT EXECUTE ON FUNCTION ${fn} TO app_user;`)
        expect(rolesSql).toContain(`REVOKE EXECUTE ON FUNCTION ${fn} FROM app_user;`)
      }
    }
  })

  it('lets only an unbound caller grant or withdraw', () => {
    const latest = latestFunctionDefinitions()
    for (const name of ['auth_grant_account', 'auth_withdraw_account']) {
      expect(latest.get(name) ?? '').toContain(
        "IF nullif(current_setting('app.user_id', true), '') IS NOT NULL THEN",
      )
    }
  })

  it('lists only live accounts with a verified email', () => {
    const body = latestFunctionDefinitions().get('auth_list_account_grants') ?? ''
    expect(body).toContain('u.email_verified_at IS NOT NULL')
    expect(body).toContain("u.email <> 'deleted-' || u.id::text || '@deleted.invalid'")
    expect(body).toContain("u.password_hash <> '!erased'")
  })
})

describe('auth_list_account_logins (0062, issue #653)', () => {
  it('revokes EXECUTE from PUBLIC and grants it in provision-roles', () => {
    expect(accountLoginsSql).toContain(
      'REVOKE ALL ON FUNCTION auth_list_account_logins(uuid) FROM PUBLIC;',
    )
    expect(rolesSql).toContain(
      'GRANT EXECUTE ON FUNCTION auth_list_account_logins(uuid) TO app_user;',
    )
  })

  it('answers only a caller bound to the account, and skips tombstones', () => {
    const body = latestFunctionDefinitions().get('auth_list_account_logins') ?? ''
    expect(body).toContain(
      "IF nullif(current_setting('app.user_id', true), '') IS DISTINCT FROM p_account::text THEN",
    )
    expect(body).toContain("u.email <> 'deleted-' || u.id::text || '@deleted.invalid'")
    expect(body).toContain("u.password_hash <> '!erased'")
    expect(body).not.toContain('email_verified_at')
  })
})

describe('provision-roles.sql append-and-supersede grants', () => {
  it('memory_events and audit_log are INSERT-only for the runtime role', () => {
    expect(rolesSql).toMatch(/GRANT SELECT, INSERT ON memory_events, audit_log/)
    expect(rolesSql).not.toMatch(/UPDATE[^\n]*memory_events/)
    expect(rolesSql).not.toMatch(/DELETE[^\n]*memory_events/)
  })

  it('no DELETE grant on any memory-domain table (the write path cannot destroy data)', () => {
    const memoryDomain =
      /DELETE[^\n]*(memories|memory_edges|commitments|facts|consolidation_proposals|fact_proposals|agent_sessions)/
    expect(rolesSql).not.toMatch(memoryDomain)
  })

  it('runtime role is NOBYPASSRLS', () => {
    expect(rolesSql).toContain('NOBYPASSRLS')
  })
})

describe('judgment opt-in table (0043, issue #225)', () => {
  it('derives the mode CHECK from the schema and defaults to off', () => {
    expect(judgmentPolicySql).toContain(
      `CHECK ("user_judgment_policy"."mode" IN (${judgmentModeSchema.options.map((m) => `'${m}'`).join(', ')}))`,
    )
    expect(judgmentPolicySql).toContain('"user_id" uuid PRIMARY KEY NOT NULL')
    expect(judgmentPolicySql).toContain(`"mode" text DEFAULT 'off' NOT NULL`)
    expect(judgmentPolicySql).toContain(
      'FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade',
    )
  })

  it('carries the NULLIF-guarded tenant policy with FORCE', () => {
    expect(judgmentPolicySql).toContain(
      'ALTER TABLE "user_judgment_policy" ENABLE ROW LEVEL SECURITY',
    )
    expect(judgmentPolicySql).toContain(
      'CREATE POLICY "tenant_isolation" ON "user_judgment_policy"',
    )
    expect(judgmentPolicySql).toContain(`NULLIF(current_setting('app.user_id', true), '')::uuid`)
    expect(judgmentPolicySql).toContain(
      'ALTER TABLE "user_judgment_policy" FORCE ROW LEVEL SECURITY',
    )
    expect(judgmentPolicySql).not.toMatch(/DROP (TABLE|POLICY)/)
  })

  it('runtime grant is SELECT/INSERT/UPDATE, no DELETE', () => {
    expect(rolesSql).toContain('GRANT SELECT, INSERT, UPDATE ON user_judgment_policy TO app_user;')
    expect(rolesSql).not.toMatch(/DELETE[^\n]*user_judgment_policy/)
  })
})

describe('resolution proposals table (0044, issue #229)', () => {
  it('derives the status and probability CHECKs from the schema', () => {
    expect(resolutionProposalsSql).toContain(
      `CHECK ("resolution_proposals"."status" IN (${proposalStatusSchema.options.map((m) => `'${m}'`).join(', ')}))`,
    )
    expect(resolutionProposalsSql).toContain(
      `"resolution_proposals"."probability" >= ${PROBABILITY_BOUNDS.min} AND "resolution_proposals"."probability" <= ${PROBABILITY_BOUNDS.max}`,
    )
  })

  it('keys tenant-composite FKs to the memory and the session run, cascading', () => {
    expect(resolutionProposalsSql).toContain(
      'FOREIGN KEY ("user_id","memory_id") REFERENCES "public"."memories"("user_id","id") ON DELETE cascade',
    )
    expect(resolutionProposalsSql).toContain(
      'FOREIGN KEY ("user_id","session_run_id") REFERENCES "public"."agent_sessions"("user_id","id") ON DELETE cascade',
    )
  })

  it('allows one OPEN proposal per commitment and one proposal per (run, commitment)', () => {
    expect(resolutionProposalsSql).toContain(
      `CREATE UNIQUE INDEX "resolution_proposals_open_idx" ON "resolution_proposals" USING btree ("user_id","memory_id") WHERE status = 'proposed'`,
    )
    expect(resolutionProposalsSql).toContain(
      'CREATE UNIQUE INDEX "resolution_proposals_run_memory_uq" ON "resolution_proposals" USING btree ("user_id","session_run_id","memory_id")',
    )
    expect(resolutionProposalsSql).toContain('"probability" double precision NOT NULL')
  })

  it('carries the NULLIF-guarded tenant policy with FORCE and a no-DELETE grant', () => {
    expect(resolutionProposalsSql).toContain(
      'CREATE POLICY "tenant_isolation" ON "resolution_proposals"',
    )
    expect(resolutionProposalsSql).toContain(
      `NULLIF(current_setting('app.user_id', true), '')::uuid`,
    )
    expect(resolutionProposalsSql).toContain(
      'ALTER TABLE "resolution_proposals" FORCE ROW LEVEL SECURITY',
    )
    expect(resolutionProposalsSql).not.toMatch(/DROP (TABLE|POLICY)/)
    expect(rolesSql).toContain('GRANT SELECT, INSERT, UPDATE ON resolution_proposals TO app_user;')
    expect(rolesSql).not.toMatch(/DELETE[^\n]*resolution_proposals/)
  })
})

describe('retention proposals table (0045, forgetting pass)', () => {
  const inList = (values: readonly string[]) => values.map((v) => `'${v}'`).join(', ')

  it('derives the action, status, probability and pairing CHECKs from the schema', () => {
    expect(retentionProposalsSql).toContain(
      `CHECK ("retention_proposals"."action" IN (${inList(retentionActionSchema.options)}))`,
    )
    expect(retentionProposalsSql).toContain(
      `CHECK ("retention_proposals"."status" IN (${inList(retentionProposalStatusSchema.options)}))`,
    )
    expect(retentionProposalsSql).toContain(
      `"retention_proposals"."probability" >= ${PROBABILITY_BOUNDS.min} AND "retention_proposals"."probability" <= ${PROBABILITY_BOUNDS.max}`,
    )
    expect(retentionProposalsSql).toContain(
      `CHECK (("retention_proposals"."action" IN (${inList(RETENTION_ACTIONS_WITH_RELATED)})) = ("retention_proposals"."related_memory_id" IS NOT NULL))`,
    )
    expect(retentionProposalsSql).toContain(
      'CHECK ("retention_proposals"."related_memory_id" IS NULL OR "retention_proposals"."related_memory_id" <> "retention_proposals"."memory_id")',
    )
  })

  it('keys tenant-composite FKs to both memories, cascading', () => {
    expect(retentionProposalsSql).toContain(
      'ADD CONSTRAINT "retention_proposals_memory_fk" FOREIGN KEY ("user_id","memory_id") REFERENCES "public"."memories"("user_id","id") ON DELETE cascade',
    )
    expect(retentionProposalsSql).toContain(
      'ADD CONSTRAINT "retention_proposals_related_memory_fk" FOREIGN KEY ("user_id","related_memory_id") REFERENCES "public"."memories"("user_id","id") ON DELETE cascade',
    )
  })

  it('allows one OPEN proposal per memory and action', () => {
    expect(retentionProposalsSql).toContain(
      `CREATE UNIQUE INDEX "retention_proposals_open_idx" ON "retention_proposals" USING btree ("user_id","memory_id","action") WHERE status = 'proposed'`,
    )
    expect(retentionProposalsSql).toContain('"probability" double precision NOT NULL')
    expect(retentionProposalsSql).toContain('"probabilities" jsonb NOT NULL')
  })

  it('carries the NULLIF-guarded tenant policy with FORCE and a no-DELETE grant', () => {
    expect(retentionProposalsSql).toContain(
      'CREATE POLICY "tenant_isolation" ON "retention_proposals"',
    )
    expect(retentionProposalsSql).toContain(
      `NULLIF(current_setting('app.user_id', true), '')::uuid`,
    )
    expect(retentionProposalsSql).toContain(
      'ALTER TABLE "retention_proposals" FORCE ROW LEVEL SECURITY',
    )
    expect(retentionProposalsSql).not.toMatch(/DROP (TABLE|POLICY)/)
    expect(rolesSql).toContain('GRANT SELECT, INSERT, UPDATE ON retention_proposals TO app_user;')
    expect(rolesSql).not.toMatch(/DELETE[^\n]*retention_proposals/)
  })
})

/**
 * The latest definition of each SQL function across the migrations, by name: a
 * later CREATE OR REPLACE wins, so this is what a migrated database runs.
 */
function latestFunctionDefinitions(): Map<string, string> {
  const re =
    /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+(?:public\.)?"?(\w+)"?\s*\([\s\S]*?\bAS\s+(\$\w*\$)[\s\S]*?\2/gi
  const latest = new Map<string, string>()
  for (const f of migrationFiles) {
    for (const m of readFileSync(join(migrationsDir, f), 'utf8').matchAll(re)) {
      latest.set(m[1] as string, m[0])
    }
  }
  return latest
}

/** A definition's text before its body: the signature and its options. */
const functionHeader = (definition: string) => definition.split(/\bAS\s+\$\w*\$/i)[0] ?? ''

describe('SECURITY DEFINER functions (issue #591)', () => {
  const latest = latestFunctionDefinitions()
  const definers = [...latest].filter(([, d]) => /SECURITY\s+DEFINER/i.test(functionHeader(d)))

  it('pins search_path in the latest definition of every definer', () => {
    expect(definers.length).toBeGreaterThan(10)
    const unpinned = definers
      .filter(([, d]) => !/SET\s+search_path\s*=\s*public,\s*pg_temp\b/i.test(functionHeader(d)))
      .map(([name]) => name)
    expect(unpinned).toEqual([])
  })

  it("keeps auth_revoke_login_grants' token and code passes the reset's", () => {
    // The two must take tokens, then codes, in one id order (0051, 0054), or a
    // reset and a revoking password change could deadlock on shared rows.
    const passes = (name: string, login: string) => {
      const body = (latest.get(name) ?? '')
        .replace(/--[^\n]*/g, '')
        .replace(/\s+/g, ' ')
        .replaceAll(login, 'LOGIN')
      const tokens = body.match(/PERFORM 1 FROM oauth_tokens .*?UPDATE oauth_tokens [^;]*;/)
      const codes = body.match(/PERFORM 1 FROM oauth_codes .*?DELETE FROM oauth_codes [^;]*;/)
      // Tokens first: a block found after the other would be a different order.
      expect(tokens?.index, `${name}: token pass before code pass`).toBeLessThan(codes?.index ?? -1)
      return [tokens?.[0], codes?.[0]]
    }
    const reset = passes('auth_reset_password', 'v_user_id')
    expect(reset.every((block) => block?.includes('ORDER BY'))).toBe(true)
    expect(passes('auth_revoke_login_grants', 'p_login')).toEqual(reset)
  })

  it('refuses a NULL login in auth_revoke_login_grants before its tenant guard', () => {
    const body = latest.get('auth_revoke_login_grants') ?? ''
    const nullGuard = body.indexOf('IF p_login IS NULL THEN')
    expect(nullGuard).toBeGreaterThan(-1)
    expect(nullGuard).toBeLessThan(body.indexOf("current_setting('app.user_id', true)"))
  })
})

describe('fact basis (0061, issue #436)', () => {
  const sql = readFileSync(join(import.meta.dirname, '../migrations/0061_fact_basis.sql'), 'utf8')

  it('bounds the lock wait, then adds one nullable column and the generated CHECK', () => {
    const statements = sql.replace(/^--.*\n/gm, '').split('--> statement-breakpoint')
    expect(statements.map((statement) => statement.trim())).toEqual([
      "SET LOCAL lock_timeout = '5s';",
      'ALTER TABLE "facts" ADD COLUMN "basis" text;',
      `ALTER TABLE "facts" ADD CONSTRAINT "facts_basis_check" CHECK ("facts"."basis" IN (${factBasisSchema.options.map((b) => `'${b}'`).join(', ')}));`,
    ])
  })
})
