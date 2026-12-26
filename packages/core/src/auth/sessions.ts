// SPDX-License-Identifier: Apache-2.0
// Session lifecycle. The apps->core->db layer: REST
// routes call login()/authenticateToken() and stay thin; all DB access goes
// through the narrow packages/db session wrappers.
//
// Token scheme (mirrors the api_key scheme): the bearer token is
// 32 bytes of CSPRNG entropy, base64url-encoded. The SERVER STORES ONLY ITS
// SHA-256 HASH — the plaintext is returned to the client once and never
// persisted. A stolen DB therefore yields no usable tokens. SHA-256 (not
// argon2id) is correct here: the input is high-entropy random, so there is no
// dictionary to defend against and the lookup must be a fast indexed equality.
//
// Never log the token, its hash, the password, or the email (hard rule 6).
import { createHash, randomBytes } from 'node:crypto'
import {
  CredentialChangedError,
  getUserByEmail,
  insertSession,
  LoginDisabledError,
  resolveSession,
  rotatePasswordAndRevokeOthers,
} from '@3ngram/db'
import { type LoginHandle, openLogin, sealLogin } from './login-handle.js'
import { hashPassword, verifyPassword } from './password.js'
import { InvalidCurrentPasswordError, verifyCurrentPasswordHash } from './users.js'

const TOKEN_BYTES = 32
const MS_PER_HOUR = 60 * 60 * 1000

// A real argon2id hash of a throwaway secret. verifyPassword() against it on
// the unknown-user path keeps wrong-password and unknown-user timing-equivalent
// so the 401 cannot be turned into a user-enumeration oracle.
const DUMMY_HASH =
  '$argon2id$v=19$m=19456,t=2,p=1$e2lBga7zHkLZ0Vmn31bOow$f3Xri60rccjTW/QVuUQl1mvCPORxy2dYEbzjy3Xf3zI'

export class EmailNotVerifiedError extends Error {
  constructor() {
    super('email is not verified')
    this.name = 'EmailNotVerifiedError'
  }
}

/**
 * A freshly minted session — the plaintext token plus its absolute expiry.
 * `userId` identifies the authenticated subject, so a caller can bind what
 * it does next to that account without a second resolve round-trip.
 */
export interface SessionGrant {
  userId: string
  token: string
  expiresAt: Date
}

/** sha256(token) hex — the only form of the token the DB ever sees. */
function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export type { LoginHandle }
export { CredentialChangedError, LoginDisabledError }

/**
 * Verify a credential pair WITHOUT minting a session. Returns the authenticated
 * subject's user id, or undefined in every case verifyLogin() answers that way
 * (wrong password, unknown email, sign-in disabled) — the caller maps all of
 * them to a uniform 401 (no user enumeration). The
 * unknown-user branch still runs an argon2id verify against a dummy hash so the
 * two failure paths are timing-equivalent and the 401 cannot be turned into an
 * enumeration oracle.
 *
 * This answers "is this the password", nothing more. The argon2id and
 * timing-equalization step lives in verifyLogin, which this wraps. A caller
 * that goes on to mint something for the login (a session, an OAuth code)
 * must call verifyLogin instead and pass its handle on: the mint compares
 * the verified hash under a row lock, and an id alone cannot be compared.
 * login() and the OAuth consent do that (issues #567, #575). Never pair this
 * with issueSession for a password sign-in.
 */
export async function verifyCredentials(
  email: string,
  password: string,
): Promise<string | undefined> {
  return (await verifyLogin(email, password))?.userId
}

/**
 * The single source of the argon2id + timing-equalization step. Returns a
 * handle on the login that was verified (its id; the password hash that was
 * verified stays inside core, issue #574), or undefined for a
 * wrong password, an unknown email and a login whose direct sign-in is
 * disabled (issue #529), all three alike. Correct credentials on an
 * unverified account throw EmailNotVerifiedError. The OAuth consent passes the result on
 * to the code insert, which refuses when the login's hash has moved since (a
 * reset or change committed in between, issue #567). The hash goes to that
 * insert and nowhere else: the handle does not expose it, so a transport
 * cannot log it or put it in a response (rule 6).
 * The consent's account picker (issue #506) sends the browser a SHA-256
 * fingerprint of it inside a signed login proof, never the hash itself.
 */
export async function verifyLogin(
  email: string,
  password: string,
): Promise<LoginHandle | undefined> {
  const user = await getUserByEmail(email)
  const ok = await verifyPassword(user?.passwordHash ?? DUMMY_HASH, password)
  if (!user || !ok) return undefined
  // Direct sign-in is disabled for this account (issue #529): the answer is
  // the wrong-password one, after the same argon2id work, and it comes before
  // the unverified-email answer so the flag reveals nothing about the account.
  if (user.loginDisabledAt !== null) return undefined
  if (user.emailVerifiedAt === null) throw new EmailNotVerifiedError()
  return sealLogin({ userId: user.id, passwordHash: user.passwordHash })
}

/**
 * Mint a session for an already-authenticated user; authenticates nothing.
 *
 * `verified` is the handle verifyLogin returned for a password sign-in. With
 * it the insert refuses (CredentialChangedError) when the password has been
 * reset or changed since it was checked (issue #575). Omit it only where no
 * password was checked (email verification).
 *
 * `ttlHours` is supplied by the transport (it owns the env contract via
 * loadEnv) so core stays free of a config dependency and the TTL is a single,
 * validated boundary value.
 */
export async function issueSession(
  userId: string,
  ttlHours: number,
  verified?: LoginHandle,
): Promise<SessionGrant> {
  const token = randomBytes(TOKEN_BYTES).toString('base64url')
  const expiresAt = new Date(Date.now() + ttlHours * MS_PER_HOUR)
  await insertSession(
    userId,
    hashToken(token),
    expiresAt,
    verified === undefined ? undefined : openLogin(verified),
  )
  return { userId, token, expiresAt }
}

/**
 * Authenticate a credential pair and mint a session. Returns undefined in
 * every case verifyLogin() answers that way, and when sign-in is disabled or
 * the password is reset or changed between that check and the session insert
 * (the insert compares the verified hash under a row lock, so a session never
 * outlives a reset it raced) — the caller maps all of them to
 * a uniform 401 (no user enumeration); verifyLogin() owns the timing-safe
 * verify step.
 */
export async function login(
  email: string,
  password: string,
  ttlHours: number,
): Promise<SessionGrant | undefined> {
  const verified = await verifyLogin(email, password)
  if (verified === undefined) return undefined
  try {
    return await issueSession(verified.userId, ttlHours, verified)
  } catch (error) {
    // Sign-in was disabled between the check above and the insert (#529), or
    // the password was reset or changed in between (#575): the password that
    // was checked is no longer the account's, so this is a wrong password.
    if (error instanceof LoginDisabledError || error instanceof CredentialChangedError) {
      return undefined
    }
    throw error
  }
}

/**
 * Resolve a bearer token to its owner's user id, or undefined when the token
 * is unknown or expired (the resolver filters expired sessions). The caller
 * binds the id into the request context; the plaintext never leaves here.
 */
export async function authenticateToken(token: string): Promise<string | undefined> {
  const session = await resolveSession(hashToken(token))
  return session?.userId
}

/** What a password change does beyond the password and the other sessions. */
export interface ChangePasswordOptions {
  /**
   * Also end every OAuth grant the login made (issue #571): revoke its live
   * tokens and delete its codes, its own and those it authorized for other
   * accounts, as a password reset always does. Default false: a routine
   * change keeps connected apps connected. API keys are not touched.
   */
  revokeOauthGrants?: boolean | undefined
}

/**
 * Rotate an authenticated user's password AND revoke every OTHER live session,
 * keeping the one that made the request. Orchestration lives here,
 * not in the transport (hard rule 5): the route hands core the plaintext bearer
 * token of the current request; hashToken() is PRIVATE to this module, so the
 * hash is derived INSIDE core and the plaintext never leaves it.
 *
 * ATOMICITY: the password UPDATE and the session DELETE commit in ONE
 * DB transaction (rotatePasswordAndRevokeOthers, packages/db). A failure in
 * EITHER write rolls BOTH back, so we can never leave the new hash live while
 * other sessions stay valid (which the previous two-await version did when the
 * session delete failed AFTER the password commit, locking the user out of any
 * retry). The CURRENT password is verified read-only FIRST: a wrong password
 * throws {@link InvalidCurrentPasswordError} BEFORE the transaction opens, so a
 * failed rotation revokes nothing and writes nothing. The verified stored hash
 * is the compare-and-swap predicate for the in-tx UPDATE — a concurrent rotation
 * that already moved the hash matches zero rows, so the tx rolls back and we
 * throw the same uniform error (TOCTOU-safe, revoking nothing).
 *
 * `options.revokeOauthGrants` (issue #571) also ends, in that same
 * transaction, every OAuth grant the login made: see
 * {@link ChangePasswordOptions}.
 *
 * Never log the token, its hash, or either password (hard rule 6).
 */
export async function changePasswordAndRevokeOthers(
  userId: string,
  currentPassword: string,
  newPassword: string,
  currentToken: string,
  options: ChangePasswordOptions = {},
): Promise<void> {
  const storedHash = await verifyCurrentPasswordHash(userId, currentPassword)
  const newHash = await hashPassword(newPassword)
  const rotated = await rotatePasswordAndRevokeOthers(
    userId,
    storedHash,
    newHash,
    hashToken(currentToken),
    options.revokeOauthGrants === true,
  )
  if (!rotated) throw new InvalidCurrentPasswordError()
}
