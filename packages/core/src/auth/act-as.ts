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

/**
 * The accounts `loginUserId` may authorize, as the deployment decides. The
 * resolver owns that policy in full: it must return only accounts that are
 * live and verified, and a grant made through it is not re-checked at refresh,
 * so a deployment that withdraws an account must revoke the grant itself.
 */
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
  const target = targets.find((candidate) => candidate.tenantId.toLowerCase() === wanted)
  if (target === undefined) return undefined
  if (wanted === loginUserId.toLowerCase()) return { userId: loginUserId }
  // The subject is the resolver's own id for the account, never the form
  // value; lower-cased, the form every id comparison downstream expects.
  return { userId: target.tenantId.toLowerCase(), actorUserId: loginUserId }
}

/**
 * Thrown by the code mint when the deployment stopped granting the account
 * while the consent was in flight (issue #568). The code was deleted again;
 * transports answer it like an account the login was never granted.
 */
export class ActAsWithdrawnError extends Error {
  constructor() {
    super('act_as_withdrawn')
    this.name = 'ActAsWithdrawnError'
  }
}
