// SPDX-License-Identifier: Apache-2.0
// OAuth authorization-server provider: the
// authorization-code + PKCE policy behind /oauth/authorize + /oauth/token.
// The provider and client types are declared locally so core has no
// transport SDK dependency.
//
// Grant mechanics:
// - authorize: mint a 32-byte CSPRNG code, store its SHA-256 hash (the code
//   value never touches the DB — token_hash pattern) PKCE-bound with a 60s TTL,
//   302 back to the resolved redirect_uri (byte-exact registered, or an RFC
//   8252 loopback URI whose port the native client chose) with state preserved.
// - exchangeAuthorizationCode: CONSUME-THEN-VERIFY — the atomic
//   auth_consume_oauth_code resolver burns the code first (single-use under
//   concurrency), THEN client binding, PKCE S256, and redirect_uri are checked.
//   A failed exchange can never be retried; every failure is the uniform
//   invalid_grant (no oracle).
// - exchangeRefreshToken: one-time rotation — the predecessor is revoked in
//   the same transaction that inserts the successor pair (rotated_from chain);
//   reuse of a rotated/revoked refresh token fails closed.
//
// Failures are thrown as OAuthGrantError with an RFC 6749 error code; the
// transport maps them to the SDK's typed errors (a generic Error
// becomes the opaque 500). Never log or embed token/code/secret material in
// errors (hard rule 6).
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  consumeOauthCode,
  deleteOauthCode,
  insertOauthCode,
  insertOauthTokenPair,
  type NewOauthToken,
  resolveOauthToken,
  rotateOauthRefreshToken,
} from '@3ngram/db'
import { hasForbiddenUriCharacter } from '@3ngram/schema'
import { type LimitsResolver, resolveResourceLimits } from '../budget/index.js'
import { ActAsWithdrawnError } from './act-as.js'
import { type LoginHandle, openLogin } from './login-handle.js'
import {
  MEMORY_READ_SCOPE,
  MEMORY_WRITE_SCOPE,
  type OAuthVerifyConfig,
  parseScopes,
  signAccessToken,
  verifyAccessToken,
} from './oauth.js'
import {
  type OAuthClientInformation,
  type OAuthClientsStore,
  oauthClientsStore,
} from './oauth-clients.js'

/** Access tokens live ≤1h; refresh tokens 30 days; codes 60s. */
export const ACCESS_TOKEN_TTL_SECONDS = 3600
const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 3600
const CODE_TTL_MS = 60_000
const TOKEN_BYTES = 32

/** An omitted scope grants the full v1 pair (two scopes only). */
const DEFAULT_SCOPE = `${MEMORY_READ_SCOPE} ${MEMORY_WRITE_SCOPE}`

/** RFC 6749 error codes the provider can fail with; the route maps to SDK errors. */
export type OAuthGrantFailure =
  | 'invalid_grant'
  | 'invalid_client'
  | 'invalid_target'
  | 'invalid_token'

/** A typed grant failure — the message is the code, never request material. */
export class OAuthGrantError extends Error {
  readonly code: OAuthGrantFailure
  constructor(code: OAuthGrantFailure) {
    super(code)
    this.name = 'OAuthGrantError'
    this.code = code
  }
}

/** RFC 6749 §5.1 token response — structural mirror of the SDK `OAuthTokens`. */
export interface OAuthTokenResponse {
  access_token: string
  token_type: 'bearer'
  expires_in: number
  scope: string
  /**
   * OPTIONAL per RFC 6749 §5.1, and genuinely absent here: a client that never
   * advertised the `refresh_token` grant is not issued one, because the token
   * route would reject it as invalid_client on first use.
   */
  refresh_token?: string
}

/**
 * Parameters for issuing a code: the OAuth authorization parameters PLUS the
 * authenticated userId — the consent transport authenticates first and passes
 * the subject in.
 */
export interface AuthorizeCodeGrant {
  /**
   * The code's subject. It must be a live account: the mint throws
   * AccountDeletedError for a missing or erased one and inserts nothing,
   * whoever approved it (issue #568).
   */
  userId: string
  /**
   * The login that authorized this code, when it is not `userId` (issue #506).
   * Only resolveConsentSubject produces one; omit for a login's own grant.
   */
  actorUserId?: string | undefined
  /**
   * The login the consent authenticated, as verifyLogin or redeemLoginProof
   * returned it: a handle on the login and the password hash that was verified.
   * The code is minted only if that is still the login's hash (issue #567); a
   * reset or change in between throws CredentialChangedError. It must be the
   * login approving the grant: `actorUserId` when that is set, otherwise
   * `userId`; any other handle is refused with a TypeError. Required, so no
   * caller can skip that check by leaving it out: authorize also refuses at
   * runtime, before minting anything, when it is missing.
   */
  login: LoginHandle
  /**
   * Asked once more AFTER the code is committed, for a grant made as actor:
   * does the deployment still grant this login the account? The first answer
   * was read before any lock, so a withdrawal (and its revokeActorGrant) can
   * land between it and the mint. A false answer deletes this code, and only
   * this code, and throws ActAsWithdrawnError (issue #568): grants the login
   * already holds on the account are the deployment's to end with
   * revokeActorGrant, so a hook that wrongly answers no costs one approval
   * and no live connector. The deployment commits its withdrawal before it
   * revokes, so this check either sees the withdrawal or ran early enough
   * that the revoke deletes the code. It must answer from committed state
   * (see ActAsResolver).
   */
  stillGranted?: (() => Promise<boolean>) | undefined
  codeChallenge: string
  redirectUri: string
  /**
   * RFC 6749 §4.1.3: did the client SUPPLY redirect_uri at /authorize (vs. it
   * being RESOLVED from a single registered URI)? The transport must pass the
   * presence of the request param — when false, redirectUri is the resolved
   * value and the token endpoint MAY accept an omitted redirect_uri.
   */
  redirectUriSupplied: boolean
  scopes?: string[]
  state?: string
}

/** The one Response capability authorize uses — express.Response satisfies it. */
export interface RedirectCapable {
  redirect(status: number, url: string): void
}

/** RFC 9207 requires an HTTPS issuer in authorization responses. */
export function supportsAuthorizationResponseIssuer(issuer: string): boolean {
  return new URL(issuer).protocol === 'https:'
}

/**
 * Build an OAuth authorization response without drifting the issuer parameter
 * from authorization-server metadata. HTTP loopback development remains
 * available, but cannot claim RFC 9207 support.
 */
export function buildAuthorizationResponseUrl(
  redirectUri: string,
  issuer: string,
  params: { code?: string; error?: string; state?: string },
): string {
  const url = new URL(redirectUri)
  if (params.code !== undefined) url.searchParams.set('code', params.code)
  if (params.error !== undefined) url.searchParams.set('error', params.error)
  if (params.state !== undefined) url.searchParams.set('state', params.state)
  if (supportsAuthorizationResponseIssuer(issuer)) url.searchParams.set('iss', issuer)
  return url.href
}

/**
 * Who a successful exchange issued tokens to, for the transport's audit row:
 * the token's tenant and, when a different login authorized the grant
 * (issue #506), that login. Ids only (hard rule 6).
 */
export interface IssuedOAuthGrant {
  userId: string
  actorUserId: string | null
}

/** Structural mirror of the SDK `AuthInfo` the bearer middleware consumes. */
export interface VerifiedTokenInfo {
  token: string
  clientId: string
  scopes: string[]
  expiresAt?: number
}

/** The authorization-server provider the /oauth/authorize and /oauth/token transports call. */
export interface OAuthServerProviderShape {
  clientsStore: OAuthClientsStore
  /** PKCE is verified INSIDE exchangeAuthorizationCode (consume-then-verify). */
  skipLocalPkceValidation: boolean
  authorize(
    client: OAuthClientInformation,
    params: AuthorizeCodeGrant,
    res: RedirectCapable,
  ): Promise<void>
  challengeForAuthorizationCode(client: OAuthClientInformation, code: string): Promise<string>
  exchangeAuthorizationCode(
    client: OAuthClientInformation,
    code: string,
    codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokenResponse>
  exchangeRefreshToken(
    client: OAuthClientInformation,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokenResponse>
  verifyAccessToken(token: string): Promise<VerifiedTokenInfo>
}

/** sha256(value) hex — the only at-rest form of codes and tokens (hard rule 6). */
function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

/** RFC 7636 §4.6: S256 — base64url(sha256(verifier)) must equal the stored challenge. */
function pkceChallengeMatches(verifier: string, challenge: string): boolean {
  const computed = Buffer.from(createHash('sha256').update(verifier).digest('base64url'))
  const stored = Buffer.from(challenge)
  return computed.length === stored.length && timingSafeEqual(computed, stored)
}

/**
 * RFC 8707: a presented resource indicator must name OUR resource exactly
 * (URL-normalized compare) — tokens are only ever minted with aud = the
 * configured resource, so a mismatched ask is invalid_target, never a token.
 */
function assertResourceMatches(resource: URL | undefined, expected: string): void {
  if (resource === undefined) return
  if (resource.href !== new URL(expected).href) throw new OAuthGrantError('invalid_target')
}

/**
 * RFC 8252 §7.3 loopback hosts, as the WHATWG URL parser reports them. Each is
 * its OWN host: a registration naming `localhost` never matches a request for
 * `127.0.0.1` (or `[::1]`) — only the PORT is relaxed, never the host.
 */
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * Port-insensitive identity of an `http` loopback redirect URI: the PARSED
 * hostname (so it is normalized exactly as the parser normalizes it — case
 * folding, percent-decoding) plus the RAW path+query as presented. undefined =
 * not eligible for the RFC 8252 port relaxation.
 *
 * The tail is sliced from the ORIGINAL string rather than read off the parsed
 * URL so that URL normalization cannot widen the match (`/a/../cb` stays
 * distinct from `/cb`). Refused: a non-http scheme, a non-loopback host,
 * userinfo, the authority-less `http:host/cb` form, and a fragment — whose `#`
 * the raw tail would otherwise swallow into the path (and which RFC 6749 §3.1.2
 * bans outright anyway). The CHARACTER policy that makes a raw read agree with
 * the parser is applied by the caller, to both sides: see
 * matchesLoopbackIgnoringPort.
 */
function loopbackPortInsensitiveKey(uri: string): string | undefined {
  if (uri.includes('#')) return undefined
  const authorityStart = uri.indexOf('://')
  if (authorityStart === -1) return undefined
  let parsed: URL
  try {
    parsed = new URL(uri)
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'http:') return undefined
  if (!LOOPBACK_HOSTNAMES.has(parsed.hostname)) return undefined
  if (parsed.username !== '' || parsed.password !== '') return undefined
  const authorityAndTail = uri.slice(authorityStart + 3)
  const tailStart = authorityAndTail.search(/[/?]/)
  const rawTail = tailStart === -1 ? '' : authorityAndTail.slice(tailStart)
  // An absent or query-only path IS `/` to the parser (and to the request the
  // client will make), so normalize that one case rather than keying `` and
  // `?x=1` as if they named something other than `/` and `/?x=1`.
  return `${parsed.hostname}${rawTail.startsWith('/') ? rawTail : `/${rawTail}`}`
}

/**
 * RFC 8252 §7.3: a native client binds an EPHEMERAL loopback port, so the AS
 * MUST allow any port at request time. True when both URIs are `http` on the
 * same loopback host (compared as the URL parser normalizes a host, so
 * `LOCALHOST` is `localhost` — but the three loopback names stay distinct) with
 * an identical path and query — the port alone may differ (on either side: a
 * registration that named a port does not pin it).
 */
export function matchesLoopbackIgnoringPort(registered: string, requested: string): boolean {
  // Neither side may carry a character the URI grammar forbids, because keying
  // the RAW bytes only agrees with the parser while both readings coincide:
  // `http://localhost\@evil.com/cb` keys as `/cb` but MEANS `/@evil.com/cb`.
  //
  // This is not a second validation boundary — the constraint is still DEFINED
  // once, in schema, and imported here. Every URI the current redirectUriSchema
  // admits passes trivially, so the rule bites in exactly two places: the
  // REQUESTED value, which authorizeRequestSchema deliberately carries as an
  // opaque string and never shape-checks; and a LEGACY oauth_clients row
  // registered before that schema refine existed. Such a row simply falls back
  // to byte-exact matching — what it had before this change — rather than
  // gaining a relaxation whose key could disagree with the parser.
  if (hasForbiddenUriCharacter(registered) || hasForbiddenUriCharacter(requested)) return false
  const registeredKey = loopbackPortInsensitiveKey(registered)
  return registeredKey !== undefined && registeredKey === loopbackPortInsensitiveKey(requested)
}

/**
 * Resolve the effective redirect URI for an authorization request: a presented
 * value must byte-exactly match a registered one (no wildcards, no path-prefix
 * or query relaxation), with ONE exception — RFC 8252 §7.3 loopback URIs, where
 * the port is ignored on both sides (see matchesLoopbackIgnoringPort). An
 * omitted value is only valid when exactly one URI is registered. undefined =
 * reject (the transport 400s WITHOUT redirecting — never to an unvetted URI).
 *
 * The REQUESTED value (ephemeral port and all) is what comes back, because that
 * is the URI the 302 targets, the value stored on the authorization code, and
 * the one /oauth/token compares byte-exact against.
 */
export function resolveRegisteredRedirectUri(
  client: Pick<OAuthClientInformation, 'redirect_uris'>,
  requested: string | undefined,
): string | undefined {
  if (requested === undefined) {
    return client.redirect_uris.length === 1 ? client.redirect_uris[0] : undefined
  }
  if (client.redirect_uris.includes(requested)) return requested
  const loopbackMatch = client.redirect_uris.some((registered) =>
    matchesLoopbackIgnoringPort(registered, requested),
  )
  return loopbackMatch ? requested : undefined
}

interface MintedTokenPair {
  response: OAuthTokenResponse
  accessRow: NewOauthToken
  /** Absent when the client never advertised the refresh_token grant. */
  refreshRow: NewOauthToken | undefined
}

/**
 * Mint an access JWT and — only when the client advertised the `refresh_token`
 * grant — an opaque refresh token; rows carry hashes only.
 *
 * The grant check is NOT redundant with the token route's
 * `client.grant_types.includes(input.grant_type)` gate. That gate rejects a
 * refresh EXCHANGE; this one governs ISSUANCE. Without it a client registered
 * for `authorization_code` alone (also the schema default when a CIMD document
 * omits grant_types) receives a refresh token that the very next request
 * rejects as invalid_client — inert on arrival, with nothing in the response
 * telling the client so. Suppressing it here makes the token response state
 * what the AS will actually honour.
 */
async function buildTokenPair(
  userId: string,
  client: OAuthClientInformation,
  scope: string,
  config: OAuthVerifyConfig,
): Promise<MintedTokenPair> {
  const clientId = client.client_id
  const accessExpiresAt = new Date(Date.now() + ACCESS_TOKEN_TTL_SECONDS * 1000)
  const accessToken = await signAccessToken({ userId, scope, expiresAt: accessExpiresAt }, config)
  const accessRow: NewOauthToken = {
    tokenHash: sha256Hex(accessToken),
    kind: 'access',
    clientId,
    scope,
    expiresAt: accessExpiresAt,
  }
  const response: OAuthTokenResponse = {
    access_token: accessToken,
    token_type: 'bearer',
    expires_in: ACCESS_TOKEN_TTL_SECONDS,
    scope,
  }
  if (!client.grant_types.includes('refresh_token')) {
    return { response, accessRow, refreshRow: undefined }
  }
  const refreshExpiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_SECONDS * 1000)
  const refreshToken = randomBytes(TOKEN_BYTES).toString('base64url')
  return {
    response: { ...response, refresh_token: refreshToken },
    accessRow,
    refreshRow: {
      tokenHash: sha256Hex(refreshToken),
      kind: 'refresh',
      clientId,
      scope,
      expiresAt: refreshExpiresAt,
    },
  }
}

/**
 * Tell the transport's observer about a committed exchange. The code is burned
 * or the predecessor refresh revoked by now, so an observer that throws must
 * not cost the client its tokens (issue #548): the error is dropped.
 *
 * The parameter type `(grant) => void` also admits an async function. Its
 * rejection would arrive after the exchange returned, as an unhandled
 * rejection, so a returned thenable gets a handler that drops it too (issue
 * #569).
 */
function notifyIssued(
  onIssued: ((grant: IssuedOAuthGrant) => void) | undefined,
  grant: IssuedOAuthGrant,
): void {
  try {
    const result: unknown = onIssued?.(grant)
    if (isThenable(result)) result.then(undefined, ignoreRejection)
  } catch {
    // Deliberately empty: the audit row the observer feeds is fire-and-forget.
  }
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  )
}

function ignoreRejection(): void {
  // Deliberately empty: see notifyIssued.
}

/**
 * Build the provider over a resolved OAuth config (the transport owns the env
 * boundary via loadOAuthConfig, core stays config-free — verifyAccessToken
 * precedent). Stateless: safe to construct per request.
 */
export function createOAuthServerProvider(
  config: OAuthVerifyConfig,
  resolveLimits?: LimitsResolver,
  onIssued?: (grant: IssuedOAuthGrant) => void,
): OAuthServerProviderShape {
  return {
    clientsStore: oauthClientsStore,
    skipLocalPkceValidation: true,

    async authorize(client, params, res) {
      // The type requires `login`; a caller without types (plain JavaScript)
      // must not be able to skip the current-password check by omitting it.
      // openLogin also refuses anything that is not a handle core made, so a
      // look-alike object cannot stand in for a credential check (issue #574).
      if (params.login === undefined || params.login === null) {
        throw new TypeError('authorize requires the verified login')
      }
      const login = openLogin(params.login)
      // The verified login must be the one approving this grant: the actor
      // when it authorizes another account, otherwise the subject itself. A
      // handle is proof of one login's password, so it mints for nobody else.
      const approver = params.actorUserId ?? params.userId
      if (login.userId.toLowerCase() !== approver.toLowerCase()) {
        throw new TypeError('the verified login is not the one approving this grant')
      }
      const code = randomBytes(TOKEN_BYTES).toString('base64url')
      const scope =
        params.scopes !== undefined && params.scopes.length > 0
          ? params.scopes.join(' ')
          : DEFAULT_SCOPE
      const row = {
        codeHash: sha256Hex(code),
        clientId: client.client_id,
        redirectUri: params.redirectUri,
        redirectUriSupplied: params.redirectUriSupplied,
        codeChallenge: params.codeChallenge,
        scope,
        expiresAt: new Date(Date.now() + CODE_TTL_MS),
        actorUserId: params.actorUserId,
      }
      await insertOauthCode(params.userId, row, login)
      if (
        params.actorUserId !== undefined &&
        params.stillGranted !== undefined &&
        !(await params.stillGranted())
      ) {
        await deleteOauthCode(params.userId, row.codeHash)
        throw new ActAsWithdrawnError()
      }
      res.redirect(
        302,
        buildAuthorizationResponseUrl(params.redirectUri, config.issuer, {
          code,
          ...(params.state === undefined ? {} : { state: params.state }),
        }),
      )
    },

    async challengeForAuthorizationCode(): Promise<string> {
      // skipLocalPkceValidation: true — PKCE is verified inside
      // exchangeAuthorizationCode AFTER the atomic consume, so a non-consuming
      // challenge lookup (which RLS rightly makes impossible pre-tenant) is
      // never needed. Reaching this is a programming bug.
      throw new Error('PKCE is verified in exchangeAuthorizationCode (consume-then-verify)')
    },

    async exchangeAuthorizationCode(client, code, codeVerifier, redirectUri, resource) {
      assertResourceMatches(resource, config.resource)
      const codeHash = sha256Hex(code)
      const consumed = await consumeOauthCode(codeHash)
      if (consumed === undefined) throw new OAuthGrantError('invalid_grant') // unknown/expired/replayed
      // The code is burned; every check below fails closed with no retry.
      if (consumed.clientId !== client.client_id) throw new OAuthGrantError('invalid_grant')
      if (
        codeVerifier === undefined ||
        !pkceChallengeMatches(codeVerifier, consumed.codeChallenge)
      ) {
        throw new OAuthGrantError('invalid_grant')
      }
      // RFC 6749 §4.1.3: redirect_uri is REQUIRED at token ONLY IF it was
      // supplied at /authorize. The single-registered-URI flow
      // (resolveRegisteredRedirectUri) lets a client OMIT redirect_uri at
      // /authorize, in which case consumed.redirectUri is the RESOLVED value —
      // consumed.redirectUriSupplied distinguishes the two:
      //  - supplied-at-authorize  ⇒ the token request MUST present the IDENTICAL
      //    redirect_uri; omitting it (or differing) is invalid_grant.
      //  - omitted-at-authorize   ⇒ the token request MAY omit it; if present it
      //    must still match the resolved value (no smuggling a different URI).
      if (consumed.redirectUriSupplied && redirectUri === undefined) {
        throw new OAuthGrantError('invalid_grant')
      }
      if (redirectUri !== undefined && redirectUri !== consumed.redirectUri) {
        throw new OAuthGrantError('invalid_grant')
      }
      const pair = await buildTokenPair(consumed.userId, client, consumed.scope, config)
      // insertOauthTokenPair serializes against account deletion (account-lifecycle
      // lock) and refuses when the user is a deletion tombstone (resurrection
      // race). In the same transaction it stamps the code's actor (issue #506)
      // on the pair, and refuses when the code is gone or that actor was
      // deleted or erased (issue #531). The code is already burned, so every
      // refusal fails closed as the uniform invalid_grant.
      const { maxActiveMcpClients } = await resolveResourceLimits(resolveLimits, consumed.userId)
      const issued = await insertOauthTokenPair(
        consumed.userId,
        pair.accessRow,
        pair.refreshRow,
        maxActiveMcpClients,
        codeHash,
      )
      if (issued === undefined) throw new OAuthGrantError('invalid_grant')
      notifyIssued(onIssued, { userId: consumed.userId, actorUserId: issued.actorUserId })
      return pair.response
    },

    async exchangeRefreshToken(client, refreshToken, scopes, resource) {
      assertResourceMatches(resource, config.resource)
      const resolved = await resolveOauthToken(sha256Hex(refreshToken))
      // The resolver filters revoked + expired, so a rotated (= revoked)
      // predecessor never resolves — reuse fails closed right here.
      if (resolved === undefined || resolved.kind !== 'refresh') {
        throw new OAuthGrantError('invalid_grant')
      }
      if (resolved.clientId !== client.client_id) throw new OAuthGrantError('invalid_grant')
      // RFC 6749 §6: a requested scope MUST be a subset of the original grant —
      // it can only narrow, never broaden. Intersect the ask with the granted
      // scope (a requested scope outside the grant is invalid_grant, no
      // escalation); an omitted scope carries the full grant over unchanged.
      const grantedScopes = parseScopes(resolved.scope)
      let scope = resolved.scope
      if (scopes !== undefined) {
        const requested = scopes.filter((s) => s.length > 0)
        if (requested.some((s) => !grantedScopes.has(s))) {
          throw new OAuthGrantError('invalid_grant')
        }
        scope = requested.join(' ')
      }
      // Reachable only for a client that advertised refresh_token (the token
      // route gates the grant), so the rotated pair always carries a new
      // refresh row. Check it rather than assert it: a client whose advertised
      // grants were narrowed between issuance and rotation would otherwise
      // rotate into a grant with no successor token.
      const pair = await buildTokenPair(resolved.userId, client, scope, config)
      if (pair.refreshRow === undefined) throw new OAuthGrantError('invalid_grant')
      const { maxActiveMcpClients } = await resolveResourceLimits(resolveLimits, resolved.userId)
      const rotated = await rotateOauthRefreshToken(
        resolved.userId,
        sha256Hex(refreshToken),
        pair.accessRow,
        pair.refreshRow,
        maxActiveMcpClients,
      )
      // A concurrent rotation won the revoke UPDATE, or the grant's actor is
      // gone: this exchange loses, atomically.
      if (rotated === undefined) throw new OAuthGrantError('invalid_grant')
      notifyIssued(onIssued, { userId: resolved.userId, actorUserId: rotated.actorUserId })
      return pair.response
    },

    async verifyAccessToken(token) {
      const result = await verifyAccessToken(token, config)
      if (!result.ok) throw new OAuthGrantError('invalid_token')
      return {
        token,
        clientId: result.token.clientId,
        scopes: [...parseScopes(result.token.scope)],
        expiresAt: Math.floor(result.token.expiresAt.getTime() / 1000),
      }
    },
  }
}
