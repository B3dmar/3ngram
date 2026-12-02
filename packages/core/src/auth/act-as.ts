// SPDX-License-Identifier: Apache-2.0
// Which account a consent approval mints its code for (issue #506).
//
// A login authorizes itself unless the deployment's resolver says it may
// authorize other accounts. Why it may is the resolver's policy: the engine
// knows no membership, roles or organizations. The chosen account is always
// re-resolved here, after the credential check, so a form value alone never
// selects a tenant.

/** An account a login may authorize a connector for; `label` is display text. */
export interface ActAsTarget {
  tenantId: string
  label: string
}

/** The accounts `loginUserId` may authorize, as the deployment decides. */
export type ActAsResolver = (loginUserId: string) => Promise<readonly ActAsTarget[]>

/** The code's subject, and the login that authorized it when they differ. */
export interface ConsentSubject {
  userId: string
  actorUserId?: string
}

/**
 * Resolve the subject of a consent approval. No `account` means the login
 * itself. A requested account must be one the resolver returns for this
 * login; with no resolver, an account it does not return and an unknown id
 * all give `undefined`, so the caller answers them with one refusal.
 */
export async function resolveConsentSubject(
  loginUserId: string,
  account: string | undefined,
  resolveActAs: ActAsResolver | undefined,
): Promise<ConsentSubject | undefined> {
  if (account === undefined) return { userId: loginUserId }
  if (resolveActAs === undefined) return undefined
  const wanted = account.toLowerCase()
  const targets = await resolveActAs(loginUserId)
  if (!targets.some((target) => target.tenantId.toLowerCase() === wanted)) return undefined
  if (wanted === loginUserId.toLowerCase()) return { userId: loginUserId }
  return { userId: wanted, actorUserId: loginUserId }
}
