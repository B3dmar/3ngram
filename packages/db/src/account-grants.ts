// SPDX-License-Identifier: Apache-2.0
// account_grants (issue #639, migration 0058): which other accounts a login may
// authorize a connector for. The runtime role holds no privilege on the table,
// so every statement here calls one of its SECURITY DEFINER functions on the
// tenant-less admin path, like the auth resolvers (auth-admin.ts).
//
// The engine never calls these to make a decision. A deployment builds its
// consent hook (ActAsResolver) on listAccountGrants and writes grants from its
// own operator code.
//
// KEEP grantAccount AND withdrawAccount OFF EVERY REQUEST PATH. The functions
// refuse a tenant-bound caller, which guards against a misplaced call and is
// not a privilege boundary: this unbound path passes it, so a route that let a
// request choose the two ids would let any login hand itself any account.
//
// Each call is its own transaction, which is the lock order the migration
// documents: users rows in id order, then grant rows.
import { accountGrantLabelSchema } from '@3ngram/schema'
import { eq, sql } from 'drizzle-orm'
import { getAdminDb } from './client.js'
import { isCheckViolation, isForeignKeyViolation } from './pg-errors.js'
import { users } from './schema/identity.js'

/**
 * A grant was refused: `same_user` when the login and the account are one user,
 * `unknown_or_erased` when either does not exist or is erased,
 * `unverified_account` when the account has no verified email.
 */
export class AccountGrantRefusedError extends Error {
  constructor(readonly reason: 'same_user' | 'unknown_or_erased' | 'unverified_account') {
    super(`account grant refused: ${reason}`)
    this.name = 'AccountGrantRefusedError'
  }
}

/**
 * An account a login may authorize, with the label its picker shows. The
 * account's own data export shows it too: keep private notes out of it.
 */
export interface AccountGrant {
  accountUserId: string
  label: string
}

/**
 * The accounts `loginUserId` may authorize: live accounts with a verified
 * email only, oldest grant first. Reads committed state on the primary, so it
 * reflects every withdrawal committed before the call, as an ActAsResolver
 * must. It throws on a database error; never turn that into an empty list.
 */
export async function listAccountGrants(loginUserId: string): Promise<AccountGrant[]> {
  // TRUSTED: account_grants is a system table; auth_list_account_grants is SECURITY DEFINER
  const result = await getAdminDb().execute<{ account_user_id: string; label: string }>(
    sql`SELECT account_user_id, label FROM auth_list_account_grants(${loginUserId}::uuid)`,
  )
  return result.rows.map((row) => ({ accountUserId: row.account_user_id, label: row.label }))
}

/**
 * Record that `loginUserId` may authorize `accountUserId`, or replace the
 * label of a grant that exists. Returns true when the grant is new. The label
 * is trimmed and bounded by accountGrantLabelSchema (a ZodError otherwise).
 * Equal ids, a user that is unknown or erased, and an account with no
 * verified email throw AccountGrantRefusedError and write nothing, a new label
 * for an existing grant included (issue #653), so a login's data export, which
 * lists verified accounts only, misses no grant made here.
 *
 * The verified-email rule lives in this function only: a direct SQL caller of
 * auth_grant_account is not held to it.
 */
export async function grantAccount(
  loginUserId: string,
  accountUserId: string,
  label: string,
): Promise<boolean> {
  const parsed = accountGrantLabelSchema.parse(label)
  try {
    // TRUSTED: system tables only: auth_grant_account (SECURITY DEFINER), then users by id
    return await getAdminDb().transaction(async (tx) => {
      const result = await tx.execute<{ inserted: boolean }>(
        sql`SELECT auth_grant_account(${loginUserId}::uuid, ${accountUserId}::uuid, ${parsed}) AS inserted`,
      )
      // Read after the call, which refuses the other cases first and holds
      // both users rows until commit; throwing here rolls its write back.
      const [account] = await tx
        .select({ emailVerifiedAt: users.emailVerifiedAt })
        .from(users)
        .where(eq(users.id, accountUserId))
      if (!account?.emailVerifiedAt) throw new AccountGrantRefusedError('unverified_account')
      return result.rows[0]?.inserted === true
    })
  } catch (error) {
    // The label was parsed above, so a check violation here is the equal ids.
    if (isCheckViolation(error)) throw new AccountGrantRefusedError('same_user')
    if (isForeignKeyViolation(error)) throw new AccountGrantRefusedError('unknown_or_erased')
    throw error
  }
}

/**
 * Withdraw `accountUserId` from `loginUserId`. Returns whether a grant
 * existed. This only deletes the row: the tokens the login already holds for
 * that account stay live until the caller ends them with revokeActorGrant
 * (from @3ngram/core/auth),
 * AFTER this call has returned (it has then committed), retried until it
 * succeeds.
 */
export async function withdrawAccount(
  loginUserId: string,
  accountUserId: string,
): Promise<boolean> {
  // TRUSTED: account_grants is a system table; auth_withdraw_account is SECURITY DEFINER
  const result = await getAdminDb().execute<{ existed: boolean }>(
    sql`SELECT auth_withdraw_account(${loginUserId}::uuid, ${accountUserId}::uuid) AS existed`,
  )
  return result.rows[0]?.existed === true
}
