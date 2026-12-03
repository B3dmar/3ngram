// SPDX-License-Identifier: Apache-2.0
// /oauth/authorize transport. Thin by contract: validate at the one boundary
// (authorizeRequestSchema / consentSubmissionSchema), delegate redirect-URI
// matching + code issuance to packages/core, render the combined
// credentials+consent form (ONE server-rendered form, no separate
// session/cookie infra; consent persistence is deferred). The pages
// themselves are in oauth-consent-pages.ts.
//
// Two pages when the login may authorize other accounts (issue #506): a
// credentials POST that names no `account` is answered with an account picker
// instead of a code. The picker's POST carries a short-lived signed login
// proof in place of the credentials (packages/core login-proof.ts) and the
// chosen account; it passes every check the credentials POST passes, the
// password check excepted, which the proof stands in for. A credentials POST
// that already names an `account` stays one step.
//
// Status contract:
//   GET  200 the consent form; 400 for a schema-invalid request, an unknown
//        client_id, or a redirect_uri that does not match a registered one
//        (never a redirect to an unvetted URI — byte-exact match, no path or
//        query relaxation; the ONE exception is RFC 8252 §7.3, where an http
//        URI on the SAME loopback host — hosts compared as the URL parser
//        normalizes them, and localhost/127.0.0.1/[::1] never cross-match —
//        matches ignoring the port a native client bound).
//   POST 302 to the resolved redirect_uri with code+state on success;
//        200 the account picker (Cache-Control: no-store), with no code
//        minted, for correct credentials, no `account`, and a login that may
//        authorize other accounts;
//        400/403 (schema / CSRF) as above; 401 re-renders the form on wrong
//        credentials (uniform — no user enumeration, verifyLogin() handles
//        timing), and the same 401 when the password was reset or changed
//        (issue #567), or the login's direct sign-in was disabled (issue
//        #529), between the credential check and the code mint; the same 401
//        again for a login proof that does not hold (forged, expired, signed
//        for another request, or older than a password change).
//        403 access_denied, after the credential check, when the optional
//        `account` field names an account this login may not authorize
//        (issue #506; one answer for not granted, unknown, no resolver,
//        withdrawn mid-consent and a target account that is not live).
//
// CSRF (same-site + token): a double-submit pair — the GET mints
// a CSPRNG token into BOTH a SameSite=Lax HttpOnly cookie and a hidden field;
// the POST requires them to match (timing-safe). Threat model per the ADR:
// the form shows the redirect HOST next to the client name (look-alike-name
// phishing) and only the two v1 scopes exist (consent fatigue).
//
// Never log credentials, codes, or CSRF tokens.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { contentDigest, loadOAuthConfig, log } from '@3ngram/config'
import { AccountDeletedError } from '@3ngram/core'
import {
  type ActAsResolver,
  ActAsWithdrawnError,
  type ClientMetadataResolver,
  type ClientResolutionFailure,
  CredentialChangedError,
  createOAuthServerProvider,
  EmailNotVerifiedError,
  LoginDisabledError,
  type LoginProofRequest,
  type OAuthClientInformation,
  redeemLoginProof,
  resolveConsentSubject,
  resolveOAuthClient,
  resolveRegisteredRedirectUri,
  signLoginProof,
  type VerifiedLogin,
  verifyLogin,
} from '@3ngram/core/auth'
import {
  type AuthorizeRequest,
  authorizeRequestSchema,
  type ConsentSubmission,
  consentSubmissionSchema,
} from '@3ngram/schema'
import { type Request, type Response, Router, urlencoded } from 'express'
import type { RateLimiterMiddleware } from '../middleware/rate-limit.js'
import { renderAccountPickerPage, renderConsentPage } from './oauth-consent-pages.js'

/** Options the boot wiring injects: the per-IP rate limiter seam. */
export interface OAuthAuthorizeRouterOptions {
  limiter: RateLimiterMiddleware
  clientMetadataResolver: ClientMetadataResolver
  /** Accounts a login may authorize besides itself (issue #506); absent = none. */
  resolveActAs?: ActAsResolver | undefined
}

const CSRF_COOKIE = 'oauth_csrf'
const CSRF_TTL_MS = 600_000

/** Minimal cookie read for the one CSRF cookie — no cookie-parser dependency. */
function readCsrfCookie(header: string | undefined): string | undefined {
  if (header === undefined) return undefined
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq > 0 && part.slice(0, eq).trim() === CSRF_COOKIE) return part.slice(eq + 1).trim()
  }
  return undefined
}

/** Timing-safe equality over the double-submit pair. */
function csrfMatches(cookieValue: string | undefined, fieldValue: string): boolean {
  if (cookieValue === undefined) return false
  const a = Buffer.from(cookieValue)
  const b = Buffer.from(fieldValue)
  return a.length === b.length && timingSafeEqual(a, b)
}

/** Mint the CSRF pair: sets the same-site cookie, returns the hidden-field value. */
function issueCsrfToken(req: Request, res: Response): string {
  const token = randomBytes(32).toString('base64url')
  res.cookie(CSRF_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: req.secure,
    maxAge: CSRF_TTL_MS,
    path: '/oauth/authorize',
  })
  return token
}

interface ConsentTarget {
  client: OAuthClientInformation
  redirectUri: string
  redirectUriSupplied: boolean
}

/**
 * Why an /authorize request could not reach the consent form. DIAGNOSTIC ONLY —
 * the response stays a uniform invalid_client (no enumeration oracle); this
 * token exists solely for the audit line. Closed set, so it is content-free
 * under hard rule 6.
 */
type AuthorizeFailure = ClientResolutionFailure | 'unsupported_grant_type' | 'redirect_uri_mismatch'

type ConsentTargetResult =
  | { ok: true; target: ConsentTarget }
  | { ok: false; reason: AuthorizeFailure }

/**
 * Resolve client + redirect URI for a validated request, or the reason it could
 * not be resolved when the client is unknown / the redirect_uri is not
 * registered. The 400 is emitted by the caller — NEVER a redirect (the URI is
 * unvetted by definition here).
 */
async function resolveConsentTarget(
  params: AuthorizeRequest,
  redirectUriSupplied: boolean,
  clientMetadataResolver: ClientMetadataResolver,
): Promise<ConsentTargetResult> {
  let resolutionFailure: ClientResolutionFailure | undefined
  const client = await resolveOAuthClient(params.client_id, clientMetadataResolver, {
    onFailure: (reason) => {
      resolutionFailure = reason
    },
  })
  if (client === undefined) return { ok: false, reason: resolutionFailure ?? 'not_registered' }
  if (!client.grant_types.includes('authorization_code')) {
    return { ok: false, reason: 'unsupported_grant_type' }
  }
  const redirectUri = resolveRegisteredRedirectUri(client, params.redirect_uri)
  if (redirectUri === undefined) return { ok: false, reason: 'redirect_uri_mismatch' }
  // RFC 6749 §4.1.3: supplied-ness is captured at the INITIAL GET
  // /authorize (whether the CLIENT's request carried redirect_uri) and threaded
  // through the consent form — NOT derived from the POST's redirect_uri, which
  // always carries the RESOLVED URI as a hidden field. Pure pass-through of the
  // caller-supplied flag; the RFC decision stays in core.
  return { ok: true, target: { client, redirectUri, redirectUriSupplied } }
}

/**
 * A non-throwing, content-free fingerprint of the presented client_id — mirrors
 * the /oauth/token audit line. CIMD client_ids are URLs that may carry a query
 * component, so no raw prefix is safe to log (hard rule 6).
 */
function clientIdPrefix(clientId: unknown): string {
  if (typeof clientId !== 'string' || clientId.length === 0) return '(none)'
  return `sha8:${contentDigest(clientId)}`
}

/**
 * ONE structured, content-free line per REJECTED /authorize request. Without it
 * a CIMD failure is indistinguishable from a stale registration: both surface as
 * a bare 400 invalid_client with nothing written anywhere. Successes are already
 * observable (the consent form renders, then /oauth/token logs the exchange), so
 * only the rejection path needs this.
 */
function logAuthorizeRejection(clientId: unknown, reason: AuthorizeFailure): void {
  log().info(
    { client_id_prefix: clientIdPrefix(clientId), outcome: 'invalid_client', reason },
    'oauth: authorize endpoint',
  )
}

/**
 * The one answer for an `account` this login cannot authorize: ids-free line,
 * no code. `reason` goes to the log only, so an operator can tell an account
 * that was never granted from one the hook returned although it is deleted
 * (`account_deleted`) and from one the hook stopped returning between its two
 * answers (`account_withdrawn`); the response is the same for all three.
 */
function refuseAccount(
  res: Response,
  clientId: string,
  reason: 'account_not_granted' | 'account_deleted' | 'account_withdrawn',
): void {
  log().info(
    { client_id_prefix: clientIdPrefix(clientId), outcome: 'access_denied', reason },
    'oauth: authorize endpoint',
  )
  res.status(403).json({ error: 'access_denied' })
}

/** GET: validate, then serve the consent form with a fresh CSRF pair. */
async function handleAuthorizeGet(
  req: Request,
  res: Response,
  clientMetadataResolver: ClientMetadataResolver,
): Promise<void> {
  const parsed = authorizeRequestSchema.safeParse(req.query)
  if (!parsed.success) {
    res.status(400).json({ error: 'invalid_request' })
    return
  }
  // Capture supplied-ness from the CLIENT's authorize request here, GET-time —
  // this is the only point that sees whether redirect_uri was actually sent.
  const result = await resolveConsentTarget(
    parsed.data,
    parsed.data.redirect_uri !== undefined,
    clientMetadataResolver,
  )
  if (!result.ok) {
    logAuthorizeRejection(parsed.data.client_id, result.reason)
    res.status(400).json({ error: 'invalid_client' })
    return
  }
  const csrfToken = issueCsrfToken(req, res)
  res
    .status(200)
    .type('html')
    .send(renderConsentPage({ ...result.target, params: parsed.data, csrfToken }))
}

/** A consent POST that passed the schema, client, redirect, CSRF and resource checks. */
interface ConsentRequest {
  req: Request
  res: Response
  data: ConsentSubmission
  target: ConsentTarget
  config: ReturnType<typeof loadOAuthConfig>
  resolveActAs: ActAsResolver | undefined
}

const INVALID_CREDENTIALS = 'Invalid email or password.'

/**
 * Every check a consent POST runs before it looks at credentials or a login
 * proof; both shapes of the submission pass through all of them. Answers the
 * request itself and returns undefined when one fails.
 */
async function validateConsentPost(
  req: Request,
  res: Response,
  { clientMetadataResolver, resolveActAs }: OAuthAuthorizeRouterOptions,
): Promise<ConsentRequest | undefined> {
  const parsed = consentSubmissionSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: 'invalid_request' })
    return undefined
  }
  // Read supplied-ness from the GET-time hidden field — NOT from the POST's
  // redirect_uri, which always carries the resolved URI.
  const result = await resolveConsentTarget(
    parsed.data,
    parsed.data.redirect_uri_was_supplied === '1',
    clientMetadataResolver,
  )
  if (!result.ok) {
    logAuthorizeRejection(parsed.data.client_id, result.reason)
    res.status(400).json({ error: 'invalid_client' })
    return undefined
  }
  if (!csrfMatches(readCsrfCookie(req.header('cookie')), parsed.data.csrf_token)) {
    res.status(403).json({ error: 'invalid_request' })
    return undefined
  }
  const config = loadOAuthConfig()
  if (
    parsed.data.resource !== undefined &&
    new URL(parsed.data.resource).href !== config.resource
  ) {
    res.status(400).json({ error: 'invalid_target' })
    return undefined
  }
  return { req, res, data: parsed.data, target: result.target, config, resolveActAs }
}

/**
 * Re-render the credential form with an error. After a credentials POST it
 * keeps the account that POST asked for; after a login-proof POST it drops the
 * account, so signing in again leads back to the picker. The proof itself is
 * never written back.
 */
function rerenderCredentials(c: ConsentRequest, status: number, error: string): void {
  const csrfToken = issueCsrfToken(c.req, c.res)
  const params = 'login_proof' in c.data ? { ...c.data, account: undefined } : c.data
  c.res
    .status(status)
    .type('html')
    .send(renderConsentPage({ ...c.target, params, csrfToken, error }))
}

/** The authorization request a login proof is bound to: the RESOLVED one. */
function proofRequest(c: ConsentRequest): LoginProofRequest {
  return {
    clientId: c.target.client.client_id,
    redirectUri: c.target.redirectUri,
    redirectUriSupplied: c.target.redirectUriSupplied,
    codeChallenge: c.data.code_challenge,
    scope: c.data.scope,
    state: c.data.state,
  }
}

/** Who a consent POST is from, and the account it asks for (undefined = its own). */
interface AuthenticatedConsent {
  login: VerifiedLogin
  account: string | undefined
  /** Set on a credentials POST that names no account: the picker may apply. */
  pickerEmail?: string
}

/**
 * Establish the login: from the credentials, or from the login proof the
 * account picker carries in their place (issue #506). Every failure of a
 * proof (bad signature, expired, another request's, a password changed since)
 * gets the wrong-password answer. Answers the request and returns undefined
 * when it fails.
 */
async function authenticateConsent(c: ConsentRequest): Promise<AuthenticatedConsent | undefined> {
  const { data } = c
  if ('login_proof' in data) {
    const login = await redeemLoginProof(data.login_proof, proofRequest(c), c.config)
    if (login === undefined) {
      rerenderCredentials(c, 401, INVALID_CREDENTIALS)
      return undefined
    }
    // The picker lists the login's own account under its own id. That choice
    // is the login authorizing itself, which needs no grant from the resolver.
    const own = data.account.toLowerCase() === login.userId.toLowerCase()
    return { login, account: own ? undefined : data.account }
  }
  // Consent only needs to confirm identity, not establish a session — calling
  // verifyLogin (not login) avoids leaving an orphan sessions row whose
  // plaintext token would be discarded.
  let login: VerifiedLogin | undefined
  try {
    login = await verifyLogin(data.email, data.password)
  } catch (error) {
    if (!(error instanceof EmailNotVerifiedError)) throw error
    rerenderCredentials(c, 403, 'Verify your email before connecting a client.')
    return undefined
  }
  if (login === undefined) {
    rerenderCredentials(c, 401, INVALID_CREDENTIALS)
    return undefined
  }
  return data.account === undefined
    ? { login, account: undefined, pickerEmail: data.email }
    : { login, account: data.account }
}

/**
 * The account picker (issue #506). A login that may authorize other accounts
 * and named none gets no code yet: it gets a page listing its own account and
 * those accounts, with a login proof in place of the credentials. Returns
 * false, having sent nothing, when there is nothing to choose between.
 */
async function offerAccountPicker(
  c: ConsentRequest,
  login: VerifiedLogin,
  email: string,
): Promise<boolean> {
  if (c.resolveActAs === undefined) return false
  const own = login.userId.toLowerCase()
  const targets = (await c.resolveActAs(login.userId)).filter(
    (target) => target.tenantId.toLowerCase() !== own,
  )
  if (targets.length === 0) return false
  const loginProof = await signLoginProof(login, proofRequest(c), c.config)
  const csrfToken = issueCsrfToken(c.req, c.res)
  // no-store: the page carries a credential-equivalent in a hidden field.
  c.res
    .status(200)
    .set('Cache-Control', 'no-store')
    .type('html')
    .send(
      renderAccountPickerPage({
        ...c.target,
        params: c.data,
        csrfToken,
        login: { userId: login.userId, email },
        targets,
        loginProof,
      }),
    )
  return true
}

/** Mint the code for `account` (undefined = the login itself) and 302 back. */
async function mintConsentCode(
  c: ConsentRequest,
  login: VerifiedLogin,
  account: string | undefined,
): Promise<void> {
  const { res, data, target, resolveActAs } = c
  const userId = login.userId
  // Issue #506: the requested account is re-resolved for the login that just
  // authenticated. No resolver, an account it does not grant and an unknown id
  // all get this one refusal, and no code.
  const subject = await resolveConsentSubject(userId, account, resolveActAs)
  if (subject === undefined) return refuseAccount(res, data.client_id, 'account_not_granted')
  const grant = {
    ...subject,
    login,
    // Asked again after the mint: the deployment may have withdrawn the
    // account since the answer above (issue #568).
    stillGranted: async () =>
      (await resolveConsentSubject(userId, account, resolveActAs)) !== undefined,
    codeChallenge: data.code_challenge,
    redirectUri: target.redirectUri,
    redirectUriSupplied: target.redirectUriSupplied,
    ...(data.scope === undefined ? {} : { scopes: data.scope.split(' ') }),
    ...(data.state === undefined ? {} : { state: data.state }),
  }
  try {
    await createOAuthServerProvider(c.config).authorize(target.client, grant, res)
  } catch (error) {
    // A password reset or change (issue #567) or a disabled sign-in (#529)
    // since the password was verified, on this POST or on the one that signed
    // the login proof: the approval is void, answered like a wrong password.
    if (error instanceof CredentialChangedError || error instanceof LoginDisabledError) {
      return rerenderCredentials(c, 401, INVALID_CREDENTIALS)
    }
    if (error instanceof ActAsWithdrawnError) {
      return refuseAccount(res, data.client_id, 'account_withdrawn')
    }
    // The engine's own check on the target: the mint refuses an account that
    // is not live (deleted or erased), whatever the hook returned. Answer it
    // like any other account this login cannot authorize, not as a 500.
    if (subject.actorUserId === undefined || !(error instanceof AccountDeletedError)) throw error
    refuseAccount(res, data.client_id, 'account_deleted')
  }
}

/** POST: CSRF + credentials or login proof, then the picker or the code. */
async function handleConsentPost(
  req: Request,
  res: Response,
  options: OAuthAuthorizeRouterOptions,
): Promise<void> {
  const consent = await validateConsentPost(req, res, options)
  if (consent === undefined) return
  const authenticated = await authenticateConsent(consent)
  if (authenticated === undefined) return
  const { login, account, pickerEmail } = authenticated
  if (pickerEmail !== undefined && (await offerAccountPicker(consent, login, pickerEmail))) return
  await mintConsentCode(consent, login, account)
}

/** Build the /oauth/authorize router behind the injected per-IP limiter. */
export function oauthAuthorizeRouter(options: OAuthAuthorizeRouterOptions): Router {
  const router = Router()
  router.get('/oauth/authorize', options.limiter, (req, res, next) => {
    handleAuthorizeGet(req, res, options.clientMetadataResolver).catch(next)
  })
  router.post(
    '/oauth/authorize',
    options.limiter,
    urlencoded({ extended: false }),
    (req, res, next) => {
      handleConsentPost(req, res, options).catch(next)
    },
  )
  return router
}
