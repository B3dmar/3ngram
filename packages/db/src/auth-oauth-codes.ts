// SPDX-License-Identifier: Apache-2.0
// Typed wrappers over the oauth_codes authorization-code path (docs/concepts/data-model.mdx;
// single-use, <=60s TTL, PKCE-bound).
//
// Two access disciplines, matching the table's RLS posture (mirrors
// auth-sessions.ts):
// - insertOauthCode(): a tenant-scoped write — the consent POST just verified
//   the user's credentials, so the INSERT runs through withTenant(userId) and
//   the oauth_codes RLS WITH CHECK enforces user_id == app.user_id.
// - consumeOauthCode(): a PRE-TENANT, ATOMIC single-use consumption — the
//   token endpoint must resolve a presented code hash to its grant BEFORE any
//   tenant context exists. It goes through the SECURITY DEFINER
//   `auth_consume_oauth_code` resolver (migrations/0003_auth_resolvers.sql),
//   which marks the code used and returns its grant in ONE statement — a
//   replayed, expired, or unknown code returns no row, so single-use holds
//   under concurrency without any app-side locking.
//
// Only the SHA-256 hash of the code ever reaches this layer (hard rule 6;
// mirrors the oauth_tokens token_hash pattern) — core mints and hashes.
import { and, eq, sql } from 'drizzle-orm'
import { getAdminDb, withTenant } from './client.js'
import {
  CredentialChangedError,
  guardCredentialIssuance,
  LoginDisabledError,
} from './credential-guard.js'
import { oauthCodes, users } from './schema/identity.js'

/** Insert shape: core supplies the pre-hashed code and the ≤60s expiry. */
export interface NewOauthCode {
  codeHash: string
  clientId: string
  redirectUri: string
  /** RFC 6749 §4.1.3: was redirect_uri present in the /authorize request? */
  redirectUriSupplied: boolean
  codeChallenge: string
  scope: string
  expiresAt: Date
  /**
   * The login that authorized this code for `userId`, when it is a different
   * account (issue #506). Omit for a login authorizing itself. Read back by
   * insertOauthTokenPair when the code is exchanged.
   */
  actorUserId?: string | undefined
}

/** The grant an atomically consumed (now burned) code resolves to. */
export interface ConsumedOauthCode {
  userId: string
  clientId: string
  redirectUri: string
  /** RFC 6749 §4.1.3: was redirect_uri present in the /authorize request? */
  redirectUriSupplied: boolean
  codeChallenge: string
  scope: string
}

/** The login a consent POST authenticated, and the password hash it verified. */
export interface VerifiedLogin {
  userId: string
  passwordHash: string
}

/**
 * Persist a PKCE-bound single-use code for an already-authenticated user.
 *
 * `userId`, the code's subject, must be a live account: under the
 * account-lifecycle lock, a missing or erased (tombstoned) row throws
 * AccountDeletedError and nothing is inserted. That holds whoever approved the
 * code, so an act-as hook that returns a deleted account mints nothing (issue
 * #568). Liveness is all the engine checks about the subject: whether its
 * email is verified is the hook's contract.
 *
 * `login` ties the code to the password it was approved with (issue #567): the
 * login's users row is read FOR SHARE and must still hold that hash, else
 * {@link CredentialChangedError}. A password reset writes that row before it
 * deletes the login's codes, so it either waits for this insert and deletes the
 * code, or has committed and this refuses. A consent that verified the old
 * password therefore cannot mint after the reset. Never log the hash (rule 6).
 * That read of the login's row also refuses, with LoginDisabledError, a login
 * whose direct sign-in was disabled after its password was verified (issue
 * #529). It is the approving login that is checked: a code another login
 * approves for an account with sign-in disabled is still minted.
 *
 * The subject's users row is read FOR SHARE as well, and nothing on it is
 * checked: the read only orders a reset of the subject against the mint. The
 * reset waits and deletes the code, or has committed, and then the mint goes
 * ahead as one made after that reset. `login` is optional here for tests
 * only; core's AuthorizeCodeGrant requires it.
 */
export async function insertOauthCode(
  userId: string,
  code: NewOauthCode,
  login?: VerifiedLogin,
): Promise<void> {
  await withTenant(userId, async (tx) => {
    // The subject must be live: refuse to mint an exchangeable code on a
    // missing or tombstoned account (the exchange itself is also guarded, but
    // minting nothing closes the window earlier).
    await guardCredentialIssuance(tx, userId)
    if (login !== undefined) {
      const [current] = await tx
        .select({ passwordHash: users.passwordHash, loginDisabledAt: users.loginDisabledAt })
        .from(users)
        .where(eq(users.id, login.userId))
        .for('share')
      if (current?.passwordHash !== login.passwordHash) throw new CredentialChangedError()
      // Sign-in was disabled for the login since its password was verified
      // (issue #529). disableLogin writes this row, so it either waits for this
      // insert (the code predates the disable) or has committed and this refuses.
      if (current.loginDisabledAt !== null) throw new LoginDisabledError()
    }
    // The subject's row too, after the login's: the exchange's order
    // (insertOauthTokenPair). A reset of the SUBJECT writes this row before it
    // deletes the account's codes, so it waits for this insert and deletes the
    // code, or has committed, and this mint is one made after the reset
    // (issue #574). FOR SHARE never conflicts with another mint's FOR SHARE.
    await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('share')
    await tx.insert(oauthCodes).values({ ...code, userId })
  })
}

/**
 * Delete one code of `userId` by its hash, and nothing else. For the consent
 * that minted it and then learned it must not stand (issue #568): the code has
 * not left the server yet, so no exchange can race this. It takes that one row
 * lock and holds no other, so it cannot deadlock with the id-ordered deleters
 * (reset, erasure, revokeActorGrantsOnAccount); a code one of them already
 * removed is simply not found.
 */
export async function deleteOauthCode(userId: string, codeHash: string): Promise<void> {
  await withTenant(userId, async (tx) => {
    await tx
      .delete(oauthCodes)
      .where(and(eq(oauthCodes.userId, userId), eq(oauthCodes.codeHash, codeHash)))
  })
}

/**
 * Atomically consume a code by its hash: marks it used and returns the grant,
 * or undefined when the hash is unknown, already used (replay), or expired —
 * the resolver's UPDATE ... WHERE used_at IS NULL guarantees exactly one
 * winner. PKCE verification happens in core AFTER consumption (consume-then-
 * verify): a failed exchange burns the code, it can never be retried.
 */
export async function consumeOauthCode(codeHash: string): Promise<ConsumedOauthCode | undefined> {
  // TRUSTED: pre-tenant code consumption via SECURITY DEFINER auth_consume_oauth_code
  const result = await getAdminDb().execute<{
    user_id: string
    client_id: string
    redirect_uri: string
    redirect_uri_supplied: boolean
    code_challenge: string
    scope: string
  }>(sql`SELECT user_id, client_id, redirect_uri, redirect_uri_supplied, code_challenge, scope
         FROM auth_consume_oauth_code(${codeHash})`)
  const row = result.rows[0]
  if (!row) return undefined
  return {
    userId: row.user_id,
    clientId: row.client_id,
    redirectUri: row.redirect_uri,
    redirectUriSupplied: row.redirect_uri_supplied,
    codeChallenge: row.code_challenge,
    scope: row.scope,
  }
}
