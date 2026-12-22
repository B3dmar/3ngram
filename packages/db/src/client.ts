// SPDX-License-Identifier: Apache-2.0
// The ONE TRUE ACCESS PATH (docs/concepts/data-model.mdx, proven by spike S3).
// Nothing outside this package sees a pool, client, or db handle (getPool() is
// package-internal, for rate-limit-store.ts). All tenant-scoped data access goes through
// withTenant(); the no-raw-db lint plugin enforces this repo-wide.
import { sql } from 'drizzle-orm'
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import type { PgTransactionConfig } from 'drizzle-orm/pg-core'
import pg from 'pg'

export type TenantTx = Parameters<Parameters<NodePgDatabase['transaction']>[0]>[0]

let db: NodePgDatabase | undefined
let pool: pg.Pool | undefined

/**
 * The shared lazy pool. Package-internal (rate-limit-store.ts); NOT exported
 * from the barrel. closeDb() ends and resets it, so callers must call this per
 * query rather than capture the pool once.
 */
export function getPool(): pg.Pool {
  if (!pool) {
    const url = process.env.DATABASE_URL
    if (!url) throw new Error('DATABASE_URL is not set')
    // TRUSTED: package-internal runtime pool; callers bind tenant via withTenant()
    pool = new pg.Pool({ connectionString: url })
  }
  return pool
}

function getDb(): NodePgDatabase {
  if (!db) db = drizzle(getPool())
  return db
}

/**
 * Run `fn` inside a transaction with tenant context bound for its duration.
 *
 * SET LOCAL via parameterized set_config(..., true) — never bare SET: under
 * transaction-mode pooling one bare SET contaminated 32/32 subsequent foreign
 * transactions. RLS policies carry the
 * NULLIF('') guard for the same pooling reason.
 *
 * `config` is the optional drizzle transaction config (e.g.
 * `{ isolationLevel: 'repeatable read' }`). drizzle emits it on the `BEGIN`,
 * BEFORE the set_config query runs, so a stronger isolation level is legal here
 * even though set_config is the first statement inside the callback. Used by the
 * multi-table data export to read every table under ONE consistent snapshot.
 */
export async function withTenant<T>(
  userId: string,
  fn: (tx: TenantTx) => Promise<T>,
  config?: PgTransactionConfig,
): Promise<T> {
  return getDb().transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.user_id', ${userId}, true)`)
    return fn(tx)
  }, config)
}

/**
 * Take the per-user ACCOUNT-LIFECYCLE advisory lock for the current transaction.
 *
 * A transaction-scoped lock (released at commit/rollback) that serializes
 * account deletion against credential issuance (OAuth code exchange + refresh
 * rotation) so neither can interleave with the other: whichever transaction wins
 * the lock runs to commit before the other touches a row. Deletion revokes +
 * tombstones under it; issuance, once it wins, refuses to mint on a tombstoned
 * user. This closes the credential-resurrection race.
 *
 * Distinct namespace from the budget lock (single-bigint key) and the
 * `auth_reset_password` lock (different classid), so it never collides with them.
 * The classid is hashtext('account_lifecycle'); the objid is hashtext of the
 * canonical uuid text, matching the `auth_reset_password` convention.
 */
export async function lockAccountLifecycle(tx: TenantTx, userId: string): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext('account_lifecycle'), hashtext(${userId}::uuid::text))`,
  )
}

/**
 * Take the per-user account-lifecycle lock in SHARED mode for the current
 * transaction — the same key {@link lockAccountLifecycle} takes exclusively.
 *
 * For paths that must not interleave with an erasure but do not exclude each
 * other: many can hold it at once, and erasure's exclusive acquisition waits for
 * all of them, then locks every one of them out. Its one call site is
 * credential-guard.ts `guardSessionMutation`, for writers of user CONTENT that
 * must never land after erasure has run: session `open`, memory revise and
 * disposition, proposal and fact-proposal apply, and retention-proposal accept. Account erasure takes the
 * same key exclusively ({@link lockAccountLifecycle}).
 *
 * A tombstone re-check AFTER acquiring this is still required — the lock orders
 * the two transactions, it does not tell you which side you are on.
 */
export async function lockAccountLifecycleShared(tx: TenantTx, userId: string): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock_shared(hashtext('account_lifecycle'), hashtext(${userId}::uuid::text))`,
  )
}

/**
 * Serialize stale-run resurrection for a tenant/project so concurrent writers
 * carrying the same stale run ID bump activation_epoch once (#178).
 */
export async function lockSessionAttach(
  tx: TenantTx,
  userId: string,
  project: string | null | undefined,
): Promise<void> {
  const key = `${userId}:${project ?? ''}`
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext('agent_session_attach'), hashtext(${key}))`,
  )
}

/**
 * Take the per-user PASSWORD-RESET advisory lock for the current transaction.
 *
 * The SAME key the `auth_reset_password` resolver (migration 0016/0020) and
 * `rotatePasswordAndRevokeOthers` take — `hashtext('auth_reset_password')` +
 * `hashtext(uuid::text)`. Account deletion takes it too so a forgotten-password
 * reset or change-password (both UPDATE `users.password_hash` by id) cannot set a
 * real hash on a tombstoned account: whoever wins the lock runs to commit first,
 * so a password write either commits-then-gets-erased-by-deletion, or runs after
 * deletion (its reset token already burned + the row tombstoned) and sets nothing.
 */
export async function lockPasswordReset(tx: TenantTx, userId: string): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext('auth_reset_password'), hashtext(${userId}::uuid::text))`,
  )
}

/**
 * Take the per-user email-verification lock for the current transaction: the
 * key the SQL functions that touch `email_verification_tokens` take
 * (`auth_verify_email`, the signup create/retry and the resend), so a caller
 * that changes `users` and then that table cannot deadlock against them
 * (issue #580: `auth_verify_email` locks a token row and then `users`, the
 * signup retry locks `users` and then the tokens, so no statement order is
 * safe against both without this).
 *
 * Order: after {@link lockAccountLifecycle} and {@link lockPasswordReset}.
 * Those SQL functions take only this lock, so nothing holds it while waiting
 * for either of the other two.
 */
export async function lockEmailVerification(tx: TenantTx, userId: string): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext('auth_verify_email'), hashtext(${userId}::uuid::text))`,
  )
}

/**
 * Pool-scoped db handle WITHOUT tenant context, for the pre-tenant system
 * tables only (`users`, `oauth_clients`, and the `rate_limits` counters). These
 * tables carry no `user_id` and no RLS, so withTenant() does not apply — the
 * identity must be created or looked up before any tenant context can exist
 * (rate_limits keys are per-IP / per-client, never per-tenant). Reuse via src/auth-admin.ts;
 * do NOT touch user-owned tables through this handle (their RLS would fail
 * closed with no app.user_id set, which is the point).
 */
// TRUSTED: pre-tenant system-table handle; RLS fails closed on user-owned tables
export function getAdminDb(): NodePgDatabase {
  return getDb()
}

/** Teardown hook: closes the pool. Used by one-shot entrypoints (apps/worker/src/once.ts) and tests. */
export async function closeDb(): Promise<void> {
  if (pool) {
    await pool.end()
    pool = undefined
    db = undefined
  }
}
