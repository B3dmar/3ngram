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
 * resolver owns that policy in full. Its contract:
 *
 * - Verified email is the resolver's to check: return only accounts whose
 *   email is verified. The engine checks only that the chosen account is live
 *   (the mint refuses a deleted or erased one); it never checks verification.
 * - Fresh answers: every call reflects each withdrawal committed before it.
 *   No cache and no lagging replica. A consent for another account asks
 *   twice, before and after the code is minted, and a stale second answer
 *   lets a consent that was in flight during a withdrawal keep its code.
 * - Also asked to decide whether to show the account picker: once on every
 *   consent that submits correct credentials and names no account. The
 *   answer's `label`s are shown on that page, so they are display text for
 *   this login. A label stored in `account_grants` is also in the account's
 *   own data export, so keep private notes about the account out of it. An
 *   empty answer (or one naming only the login itself) means no picker: the
 *   login authorizes itself, as with no resolver. A throw here fails that
 *   consent too, including a login's own.
 * - Not asked at refresh. A deployment that withdraws an account from a login
 *   ends the grant itself with revokeActorGrant, called after the withdrawal
 *   has committed and retried until it succeeds (it is idempotent): nothing
 *   in the engine ends that grant on a withdrawal.
 * - A throw fails the consent: no code reaches the client (one minted before
 *   a throwing second ask stays undelivered until it expires). Do not turn an
 *   internal error into an empty list: the second ask would read it as a
 *   withdrawal and refuse.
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
 * The other accounts the account picker offers `loginUserId`, in the
 * resolver's order: its answer without the login itself, which the picker
 * always lists first on its own. Empty means no picker (no resolver, nothing
 * granted, or only the login itself): the login authorizes itself in one step.
 */
export async function resolvePickerTargets(
  loginUserId: string,
  resolveActAs: ActAsResolver | undefined,
): Promise<readonly ActAsTarget[]> {
  if (resolveActAs === undefined) return []
  const own = loginUserId.toLowerCase()
  return (await resolveActAs(loginUserId)).filter((target) => target.tenantId.toLowerCase() !== own)
}

/**
 * The `account` to resolve for a choice made on the account picker:
 * `undefined` (the login itself) when the choice is the login's own id,
 * otherwise the choice, which {@link resolveConsentSubject} still has to
 * accept. The picker lists the login's own account under its own id, and a
 * login authorizing itself needs no grant from the resolver.
 *
 * Only for a picker choice. A consent that names `account` in one step is
 * resolved as given, so there the login's own id still has to be one the
 * resolver returns.
 */
export function pickerChoiceAccount(loginUserId: string, choice: string): string | undefined {
  return choice.toLowerCase() === loginUserId.toLowerCase() ? undefined : choice
}

/**
 * Thrown by the code mint when the deployment stopped granting the account
 * while the consent was in flight (issue #568). The code it minted was
 * deleted again and nothing else was touched: the login's earlier grants on
 * the account stay until the deployment calls revokeActorGrant. Transports
 * answer it like an account the login was never granted.
 */
export class ActAsWithdrawnError extends Error {
  constructor() {
    super('act_as_withdrawn')
    this.name = 'ActAsWithdrawnError'
  }
}
