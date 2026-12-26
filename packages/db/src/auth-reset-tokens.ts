// SPDX-License-Identifier: Apache-2.0
// Typed wrappers over the password_reset_tokens single-use path.
//
// Two access disciplines, matching the table's RLS posture (mirrors
// auth-oauth-codes.ts):
// - insertPasswordResetToken(): a tenant-scoped write. The forgot-password
//   handler has already resolved the email to a user_id, so the INSERT runs
//   through withTenant(userId) and the password_reset_tokens RLS WITH CHECK
//   enforces user_id == app.user_id — a forged userId fails closed.
// - consumePasswordResetToken(): a PRE-TENANT, ATOMIC single-use consumption.
//   The reset POST must resolve a presented token hash to its owner BEFORE any
//   tenant context exists. It goes through the SECURITY DEFINER
//   `auth_consume_password_reset_token` resolver (migrations/0015), which marks
//   the token consumed and returns its user in ONE statement — a replayed,
//   expired, or unknown token returns no row, so single-use holds under
//   concurrency without any app-side locking.
//
// Only the SHA-256 hash of the token ever reaches this layer (hard rule 6;
// mirrors the oauth_codes code_hash pattern) — core mints and hashes the
// plaintext, which is never persisted.
import { and, eq, isNotNull, sql } from 'drizzle-orm'
import { getAdminDb, withTenant } from './client.js'
import { guardCredentialIssuance } from './credential-guard.js'
import { passwordResetTokens, users } from './schema/identity.js'

/** Insert shape: core supplies the pre-hashed token and its absolute expiry. */
export interface NewPasswordResetToken {
  tokenHash: string
  expiresAt: Date
}

/**
 * Persist a single-use reset token for an already-resolved user. Runs through
 * withTenant(userId): the row is a user-owned write, so the
 * password_reset_tokens RLS WITH CHECK enforces user_id == app.user_id. Only the
 * SHA-256 hash of the token is stored (the plaintext never touches the DB).
 *
 * Returns false, storing nothing, when direct sign-in is disabled for the
 * account (issue #529): the caller answers as for an unknown email. The flag
 * is read under the account-lifecycle lock disableLogin takes, so a token is
 * either stored before the disable (which then burns it) or not at all.
 */
export async function insertPasswordResetToken(
  userId: string,
  token: NewPasswordResetToken,
): Promise<boolean> {
  return withTenant(userId, async (tx) => {
    // Refuse to mint a reset token (a future password-set credential) on a
    // tombstoned account (resurrection race).
    await guardCredentialIssuance(tx, userId)
    const disabled = await tx
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, userId), isNotNull(users.loginDisabledAt)))
    if (disabled.length > 0) return false
    await tx.insert(passwordResetTokens).values({ ...token, userId })
    return true
  })
}

/**
 * Atomically consume a reset token by its hash: marks it consumed and returns
 * its owner's user id, or undefined when the hash is unknown, already consumed
 * (replay), or expired — the resolver's UPDATE ... WHERE consumed_at IS NULL AND
 * expires_at > now() guarantees exactly one winner. The unscoped admin handle
 * calls the SECURITY DEFINER function; the function (owned by the migration
 * role) is what bypasses RLS, not us.
 */
export async function consumePasswordResetToken(tokenHash: string): Promise<string | undefined> {
  // TRUSTED: pre-tenant consume via SECURITY DEFINER auth_consume_password_reset_token
  const result = await getAdminDb().execute<{ user_id: string }>(
    sql`SELECT user_id FROM auth_consume_password_reset_token(${tokenHash})`,
  )
  return result.rows[0]?.user_id
}

/**
 * Cheap, read-only check that a reset token is currently valid (exists,
 * unconsumed, unexpired), returning its owner's user id or undefined. Used by
 * the reset route BEFORE the expensive argon2id hash so a bogus token is
 * rejected without burning CPU/memory (DoS hardening) — the route is
 * unauthenticated and the per-IP limiter fails open on store errors.
 *
 * ADVISORY ONLY: a token valid here may be consumed by a concurrent reset before
 * {@link resetPasswordAtomic} runs; that function's under-lock re-check is the
 * sole authority, so a stale peek simply yields a later undefined and a uniform
 * InvalidResetTokenError. Goes through the SECURITY DEFINER `auth_peek_reset_token`
 * resolver (password_reset_tokens has RLS ON). Never log the hash (hard rule 6).
 */
export async function peekResetToken(tokenHash: string): Promise<string | undefined> {
  // TRUSTED: pre-tenant advisory peek via SECURITY DEFINER auth_peek_reset_token
  const result = await getAdminDb().execute<{ user_id: string }>(
    sql`SELECT user_id FROM auth_peek_reset_token(${tokenHash})`,
  )
  return result.rows[0]?.user_id
}

/**
 * Atomically reset a password: consume the presented token, rotate to
 * `newPasswordHash`, revoke EVERY session, and burn EVERY other outstanding
 * reset token for the user — all in ONE transaction behind a per-user advisory
 * lock (migrations/0016 `auth_reset_password` account-takeover fix).
 * Returns the user id on success, or undefined when the token is unknown,
 * expired, already consumed, or lost a concurrent reset race — the caller maps
 * undefined to a single uniform InvalidResetTokenError (no enumeration).
 *
 * Why a single SECURITY DEFINER resolver and not the consume + read-hash +
 * rotatePasswordAndRevokeOthers triple: that split was non-atomic, so a second
 * live reset link could be consumed in the race window (escaping the sibling
 * purge) and then rotate the freshly-reset password after reading the new hash.
 * Folding consume+rotate into one serialized tx makes exactly one reset take
 * effect and renders every sibling token dead. The new password is argon2-hashed
 * by core BEFORE this call; only the hash is passed (plaintext never reaches the
 * DB; hard rule 6 — never log the hash). The unscoped admin handle calls the
 * function; the function (owned by the migration role) is what bypasses RLS.
 *
 * Isolation (issues #574, #575): the reset, the code mint, the exchange and
 * the password sign-in's session insert rely on READ COMMITTED, the Postgres
 * default, which no engine role, database or connection in this repository
 * overrides. What depends on it:
 *
 * (A password change, rotatePasswordAndRevokeOthers in auth-sessions.ts, is
 * in the reset's position towards a session insert: its `UPDATE users` waits
 * on the insert's FOR SHARE, and its session delete, a new statement, must
 * see the session that committed meanwhile.)
 *
 * - The reset's `UPDATE users` waits on a `users` row that a code mint, an
 *   exchange or a session insert holds FOR SHARE. The reset then deletes that
 *   login's sessions and codes and revokes its tokens. Each statement in the
 *   function takes a new snapshot, so those later statements see the session,
 *   code or pair that committed during the wait. Under REPEATABLE READ they
 *   would run on the snapshot from before the wait and miss it: a session,
 *   code or pair would outlive the reset.
 * - The other direction, a FOR SHARE read that waited on the reset's row
 *   lock, returns the row as the reset committed it. Three cases:
 *   - a code mint or a session insert reading the LOGIN's row compares the
 *     hash it verified with the new one and refuses;
 *   - an exchange compares no hash. A later statement reads the code again
 *     on a new snapshot, finds it deleted, and refuses;
 *   - a code mint reading the SUBJECT's row (a reset of the account the code
 *     is for, not of the login) goes ahead: it is a mint made after that
 *     reset.
 *   Under REPEATABLE READ all three reads fail with 40001 instead. Nothing
 *   leaks, but the caller sees an error where it should see a refusal, and
 *   the mint that should succeed fails too.
 *
 * Do not run these under a stronger level, and do not set
 * `default_transaction_isolation` on the runtime role or the database. The
 * integration suite asserts the level and the absence of such a setting for
 * the database and role it runs as (auth-reset-actor-grants.int.test.ts); it
 * cannot see a setting made only on a production database or pooler.
 */
export async function resetPasswordAtomic(
  tokenHash: string,
  newPasswordHash: string,
): Promise<string | undefined> {
  // TRUSTED: pre-tenant atomic reset via SECURITY DEFINER auth_reset_password
  const result = await getAdminDb().execute<{ user_id: string }>(
    sql`SELECT user_id FROM auth_reset_password(${tokenHash}, ${newPasswordHash})`,
  )
  return result.rows[0]?.user_id
}
