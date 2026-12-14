// SPDX-License-Identifier: Apache-2.0
// The login proof a two-page consent carries between its pages (issue #506).
//
// The consent form has no session: credentials and approval arrive in one
// POST. When the login may authorize other accounts, the account is chosen on
// a second page, and that page's POST carries no credentials. The proof is
// what stands in for them: a short-lived RS256 JWT, signed with the current
// OAUTH_JWKS key, saying "this login passed the credential check for exactly
// this authorization request".
//
// What keeps it from being anything else:
//   - its own `typ` and audience, so an access token is never a proof and a
//     proof is never an access token (verifyAccessToken also needs a row in
//     oauth_tokens, which a proof has none of);
//   - a digest of the authorization request (client, redirect URI and whether
//     the client supplied it, PKCE challenge, scope, state), so it cannot be
//     moved to another client, redirect or challenge;
//   - a fingerprint of the password hash that was verified, so the caller can
//     refuse it after a password reset or change (issue #567);
//   - five minutes of life.
//
// It is NOT single use: within its lifetime it can be presented again for the
// same request, and for any account the login may authorize (the chosen
// account is not bound). Nothing is stored, so nothing is there to burn.
//
// A proof replaces the password check and nothing else. What a caller owes:
//   - every check a credential POST runs before the password check (schema,
//     client and redirect resolution, CSRF pair, resource, rate limit) and
//     after it (the account's grant, the sign-in flag);
//   - verify against the RESOLVED request, never raw form fields;
//   - the login is the proof's `sub`, never a form field. It is NOT the
//     code's subject when the login authorizes another account;
//   - the password comparison: use redeemLoginProof, which is the only way
//     from a proof to a login the code grant accepts (it takes a LoginHandle,
//     and only core makes one). It reads the LOGIN's stored hash, refuses
//     unless its fingerprint equals `passwordFingerprint`, and only then
//     seals that same hash for the mint, whose locked comparison covers a
//     change after this read. verifyLoginProof alone compares nothing;
//   - one answer for every failure, the one a wrong password gets;
//   - the proof travels in a POST body only, on a page served `no-store`.
//
// Never log a proof or any claim value (hard rule 6).
import { createHash } from 'node:crypto'
import { getSignInPasswordHashById } from '@3ngram/db'
import { createLocalJWKSet, importJWK, jwtVerify, SignJWT } from 'jose'
import { type LoginHandle, openLogin, sealLogin } from './login-handle.js'
import {
  derivePublicJwks,
  LOGIN_PROOF_TYP,
  normalizeIssuer,
  type OAuthVerifyConfig,
} from './oauth.js'

const RS256 = 'RS256' as const

/** How long a login proof is accepted after the credential check, in seconds. */
export const LOGIN_PROOF_TTL_SECONDS = 300

/** The authorization request a login proof is bound to. */
export interface LoginProofRequest {
  clientId: string
  /** The resolved redirect URI, the one the code will be sent to. */
  redirectUri: string
  /** Whether the client's own /authorize request carried `redirect_uri`. */
  redirectUriSupplied: boolean
  codeChallenge: string
  /** The space-delimited scope as requested; absent is not the same as empty. */
  scope?: string | undefined
  state?: string | undefined
}

/** What a valid login proof says: who signed in, and with which password. */
export interface VerifiedLoginProof {
  userId: string
  /** {@link passwordFingerprint} of the hash the credential check verified. */
  passwordFingerprint: string
}

/**
 * The audience of a login proof. Derived from the issuer so it differs per
 * deployment, and never equal to the resource id an access token is bound to.
 */
function loginProofAudience(config: OAuthVerifyConfig): string {
  return `${normalizeIssuer(config.issuer)}/oauth/authorize#login-proof`
}

/**
 * SHA-256 of a stored password hash, base64url. One-way and safe to hand to
 * the browser inside a signed proof: the input is itself a salted argon2
 * digest. Compare it with the fingerprint of the row's current hash to learn
 * whether the password changed since the credential check.
 */
export function passwordFingerprint(passwordHash: string): string {
  return createHash('sha256').update(passwordHash).digest('base64url')
}

/**
 * One digest over every bound request parameter. JSON keeps the fields apart
 * (no concatenation ambiguity) and `null` keeps an absent scope or state
 * distinct from an empty one.
 */
function requestDigest(request: LoginProofRequest): string {
  const canonical = JSON.stringify([
    request.clientId,
    request.redirectUri,
    request.redirectUriSupplied,
    request.codeChallenge,
    request.scope ?? null,
    request.state ?? null,
  ])
  return createHash('sha256').update(canonical).digest('base64url')
}

/**
 * Sign a login proof for a login that just passed the credential check. The
 * first key signs, as for access tokens. `now` exists for tests.
 */
export async function signLoginProof(
  login: LoginHandle,
  request: LoginProofRequest,
  config: OAuthVerifyConfig,
  now: Date = new Date(),
): Promise<string> {
  const { userId, passwordHash } = openLogin(login)
  const key = config.keys[0]
  if (key === undefined) throw new Error('OAUTH_JWKS has no signing key')
  const privateKey = await importJWK({ ...key, alg: RS256 }, RS256)
  const issuedAt = Math.floor(now.getTime() / 1000)
  return new SignJWT({
    pwf: passwordFingerprint(passwordHash),
    req: requestDigest(request),
  })
    .setProtectedHeader({ alg: RS256, kid: key.kid, typ: LOGIN_PROOF_TYP })
    .setIssuer(config.issuer)
    .setAudience(loginProofAudience(config))
    .setSubject(userId)
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + LOGIN_PROOF_TTL_SECONDS)
    .sign(privateKey)
}

/**
 * Verify a presented login proof against the request it arrived with. Returns
 * `undefined` for every rejection (bad signature, wrong `typ`, audience or
 * issuer, expired, issued in the future, older than the lifetime whatever its
 * `exp` says, malformed, or bound to a different request), so the caller has
 * one answer to give. A valid proof does not say the password is still the
 * same: the caller compares `passwordFingerprint` with the current row.
 *
 * Internal to core, and not in the `@3ngram/core/auth` barrel (issue #583): a
 * transport redeems a proof with {@link redeemLoginProof}, which makes that
 * comparison.
 */
export async function verifyLoginProof(
  proof: string,
  request: LoginProofRequest,
  config: OAuthVerifyConfig,
  now: Date = new Date(),
): Promise<VerifiedLoginProof | undefined> {
  const jwks = createLocalJWKSet(derivePublicJwks(config.keys))
  let payload: Awaited<ReturnType<typeof jwtVerify>>['payload']
  try {
    const verified = await jwtVerify(proof, jwks, {
      algorithms: [RS256],
      typ: LOGIN_PROOF_TYP,
      issuer: config.issuer,
      audience: loginProofAudience(config),
      requiredClaims: ['sub', 'iat', 'exp'],
      maxTokenAge: LOGIN_PROOF_TTL_SECONDS,
      clockTolerance: 0,
      currentDate: now,
    })
    payload = verified.payload
  } catch {
    return undefined
  }
  const { sub, pwf, req } = payload
  if (typeof sub !== 'string' || sub.length === 0) return undefined
  if (typeof pwf !== 'string' || pwf.length === 0) return undefined
  if (req !== requestDigest(request)) return undefined
  return { userId: sub, passwordFingerprint: pwf }
}

/**
 * Turn a presented login proof into the login the code mint takes, or
 * `undefined`. This is the one way a transport should use a proof: it verifies
 * it against the request, reads the login's stored password hash, and
 * refuses unless that hash's fingerprint is the one the credential check
 * verified. Only then is the hash passed on, so the mint's own locked
 * comparison covers a change that lands after this read. A proof signed before
 * a password reset or change therefore redeems to nothing (issue #567), and so
 * does a proof whose login no longer exists or whose sign-in was disabled
 * since (issue #529): that login gets the one answer before any account is
 * resolved for it.
 */
export async function redeemLoginProof(
  proof: string,
  request: LoginProofRequest,
  config: OAuthVerifyConfig,
  now: Date = new Date(),
): Promise<LoginHandle | undefined> {
  const verified = await verifyLoginProof(proof, request, config, now)
  if (verified === undefined) return undefined
  const passwordHash = await getSignInPasswordHashById(verified.userId)
  if (passwordHash === undefined) return undefined
  if (passwordFingerprint(passwordHash) !== verified.passwordFingerprint) return undefined
  return sealLogin({ userId: verified.userId, passwordHash })
}
