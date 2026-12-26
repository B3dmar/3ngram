// SPDX-License-Identifier: Apache-2.0
// Disable or re-enable direct sign-in for one account (issue #529).
//
// `users.login_disabled_at` stops the account's OWN email and password from
// being used: password sign-in, a password-reset request and the OAuth consent
// credential step all answer as they do for a wrong password or an unknown
// email. Nothing already issued is touched: sessions, API keys, OAuth tokens
// and grants another login makes for the account keep working. The engine
// stores and enforces the flag; who sets it, and why, is the caller's business.
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm'
import {
  lockAccountLifecycle,
  lockEmailVerification,
  lockPasswordReset,
  withTenant,
} from './client.js'
import { AccountDeletedError, userIsLiveForIssuance } from './credential-guard.js'
import { emailVerificationTokens, passwordResetTokens, users } from './schema/identity.js'
import { auditLog } from './schema/ops.js'

/**
 * Stop `userId` from signing in with its own credentials. Returns true when
 * this call set the flag, false when it was already set (idempotent: the first
 * timestamp stands and no second audit row is written).
 *
 * Also burns the account's outstanding password-reset tokens. A reset redeemed
 * after this would revoke every session, key and grant of an account whose
 * connectors are meant to keep working, so none may survive, and none is
 * minted while the flag is set (insertPasswordResetToken checks it).
 *
 * Locks: account-lifecycle, then password-reset, then email-verification (the
 * erasure's order, issue #585). The first serializes this against reset-token minting,
 * the second against a reset in flight: that reset either committed before
 * this (and happened first) or waits and finds its token burned. The third
 * orders this against the SQL functions that touch the verification links
 * (issue #580). Redeeming a link locks a token row and then `users`, the
 * reverse of this function's writes, so without the lock the two could
 * deadlock. A signup retry and a resend cannot deadlock with this. A signup
 * retry takes the lock too, but its row lock and flag predicate (migration
 * 0053) already order it; only a resend needs the lock, so that the link it
 * inserts cannot survive the delete here.
 *
 * An account that never verified its email also loses its verification links
 * (as in erasure): redeeming one would mark the email verified, though it
 * mints no session. While the flag is set no link is issued: a signup retry
 * reads the flag under that same lock (migration 0053), a resend needs a live
 * link, which this removed, and insertEmailVerificationToken reads the flag
 * under the lifecycle lock. One
 * that ran first has its link deleted here. The links are removed on every
 * call, also when the flag was already set.
 *
 * The audit row carries ids only and commits with the change.
 *
 * @throws AccountDeletedError the account is missing or erased.
 */
export async function disableLogin(userId: string): Promise<boolean> {
  return withTenant(userId, async (tx) => {
    await lockAccountLifecycle(tx, userId)
    await lockPasswordReset(tx, userId)
    await lockEmailVerification(tx, userId)
    if (!(await userIsLiveForIssuance(tx, userId))) throw new AccountDeletedError()
    const changed = await tx
      .update(users)
      .set({ loginDisabledAt: sql`now()` })
      .where(and(eq(users.id, userId), isNull(users.loginDisabledAt)))
      .returning({ id: users.id })
    // Before the early return: a call on an already disabled account still
    // removes a link left by anything that slipped past the flag (issue #580).
    await tx.delete(emailVerificationTokens).where(eq(emailVerificationTokens.userId, userId))
    if (changed.length === 0) return false
    await tx
      .update(passwordResetTokens)
      .set({ consumedAt: sql`now()` })
      .where(and(eq(passwordResetTokens.userId, userId), isNull(passwordResetTokens.consumedAt)))
    await tx.insert(auditLog).values({ userId, actorKind: 'system', action: 'login.disable' })
    return true
  })
}

/**
 * Allow `userId` to sign in with its own credentials again. Returns true when
 * this call cleared the flag, false when it was not set. Reset tokens and
 * verification links removed by {@link disableLogin} stay removed.
 *
 * @throws AccountDeletedError the account is missing or erased.
 */
export async function enableLogin(userId: string): Promise<boolean> {
  return withTenant(userId, async (tx) => {
    await lockAccountLifecycle(tx, userId)
    await lockPasswordReset(tx, userId)
    if (!(await userIsLiveForIssuance(tx, userId))) throw new AccountDeletedError()
    const changed = await tx
      .update(users)
      .set({ loginDisabledAt: null })
      .where(and(eq(users.id, userId), isNotNull(users.loginDisabledAt)))
      .returning({ id: users.id })
    if (changed.length === 0) return false
    await tx.insert(auditLog).values({ userId, actorKind: 'system', action: 'login.enable' })
    return true
  })
}
