// SPDX-License-Identifier: Apache-2.0
import { z } from 'zod'

/**
 * OAuth client authentication methods the AS supports (client matrix: Claude = client_secret_post, ChatGPT/Cursor
 * = none; basic supported via the body shim since it is the RFC 7591 default).
 */
export const tokenEndpointAuthMethodSchema = z.enum([
  'none',
  'client_secret_post',
  'client_secret_basic',
])
export type TokenEndpointAuthMethod = z.infer<typeof tokenEndpointAuthMethodSchema>

/**
 * Credentials for user provisioning and public signup.
 * The single validation boundary for the email+password pair: `packages/core`
 * consumes this for operator-created users and the self-serve signup flow. The
 * password floor is a deliberate minimum, not a strength meter — argon2id
 * absorbs the rest at hash time.
 */
export const userCredentialsSchema = z.object({
  email: z.email().max(254).toLowerCase(),
  password: z.string().min(12).max(1024),
})
export type UserCredentials = z.infer<typeof userCredentialsSchema>

const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/)

/**
 * Authenticated change-password body (POST /auth/change-password) — the single
 * validation boundary for the change (hard rule 2). `currentPassword` is held to
 * the login floor (min 1): it only needs to be re-checkable against the stored
 * hash, and a wrong value is a uniform 401, never a 400 (no length-hint leak).
 * `newPassword` carries the provisioning floor (min 12) so a logged-in user can
 * never downgrade below userCredentialsSchema's strength minimum.
 * `revokeOauthGrants` (issue #571) is optional and must be a boolean when
 * present: true also disconnects every connected app the login authorized,
 * absent or false leaves them connected.
 */
export const changePasswordInputSchema = z.object({
  currentPassword: z.string().min(1).max(1024),
  newPassword: z.string().min(12).max(1024),
  revokeOauthGrants: z.boolean().optional(),
})
export type ChangePasswordInput = z.infer<typeof changePasswordInputSchema>

/**
 * Public signup request body (POST /auth/signup). The requester proves
 * continuity between the password-setting browser and the email-verification
 * click with a client-held random secret; the API stores only its SHA-256 hash.
 */
export const signupInputSchema = userCredentialsSchema.extend({
  clientProofHash: sha256HexSchema,
})
export type SignupInput = z.infer<typeof signupInputSchema>

/**
 * Resend-verification request body (POST /auth/resend-verification). The
 * single validation boundary for the resend: an email to look up the unverified
 * account and a fresh client-proof hash to bind the new link to the requesting
 * browser. Mirrors the signup email shape (≤254, lowercased) so a resend and a
 * signup validate identically; the route ALWAYS responds with a neutral 202
 * (unknown / already-verified emails are indistinguishable — no enumeration).
 */
export const resendVerificationInputSchema = z.object({
  email: z.email().max(254).toLowerCase(),
  clientProofHash: sha256HexSchema,
})
export type ResendVerificationInput = z.infer<typeof resendVerificationInputSchema>

/**
 * Email verification request body (POST /auth/verify-email). The token is the
 * base64url plaintext sent in the email; clientProof is the browser-held secret
 * minted at signup. core hashes both before DB lookup.
 */
export const verifyEmailInputSchema = z.object({
  token: z.string().min(1).max(1024),
  clientProof: z.string().min(1).max(1024),
})
export type VerifyEmailInput = z.infer<typeof verifyEmailInputSchema>

/**
 * Forgot-password request body (POST /auth/forgot-password) — the
 * single validation boundary for the email (hard rule 2). Only an email is
 * required: the handler resolves it to an account and ALWAYS responds 200,
 * whether or not the account exists (no enumeration), so a syntactically invalid
 * email is the ONLY 400. Mirrors loginInputSchema's email shape exactly (≤ 254,
 * lowercased) so a reset request and a login request validate identically.
 */
export const forgotPasswordInputSchema = z.object({
  email: z.email().max(254).toLowerCase(),
})
export type ForgotPasswordInput = z.infer<typeof forgotPasswordInputSchema>

/**
 * Reset-password request body (POST /auth/reset-password) — the
 * single validation boundary for the token + new password (hard rule 2). `token`
 * is the base64url plaintext minted by core (32 random bytes ⇒ 43 base64url
 * chars); it is bounded but never strength-checked here — an unknown/expired/
 * consumed token is a uniform failure from core, never a 400. `newPassword`
 * carries the provisioning floor (min 12) so a reset can never set a password
 * weaker than userCredentialsSchema's minimum.
 */
export const resetPasswordInputSchema = z.object({
  token: z.string().min(1).max(1024),
  newPassword: z.string().min(12).max(1024),
})
export type ResetPasswordInput = z.infer<typeof resetPasswordInputSchema>

/**
 * Login request body (POST /auth/login) — the single validation boundary for
 * the credential pair (hard rule 2). Deliberately laxer than
 * userCredentialsSchema: a login attempt only needs a syntactically plausible
 * email and a non-empty password. The strength floor belongs at provisioning,
 * not at the door — re-imposing min(12) here would 400 a legitimately weak
 * legacy password and leak a hint that no min(12)-length account can exist.
 * Wrong credentials always yield a uniform 401, never a 400.
 */
export const loginInputSchema = z.object({
  email: z.email().max(254).toLowerCase(),
  password: z.string().min(1).max(1024),
})
export type LoginInput = z.infer<typeof loginInputSchema>

/**
 * Issue an API key (POST /auth/api-keys) — the single validation boundary for
 * the request body (hard rule 2). `name` is REQUIRED: the api_keys.name column
 * is NOT NULL, so a label is mandatory at issuance and echoed back as metadata
 * on list. It is a human-facing identifier only, never a secret.
 */
export const issueApiKeyInputSchema = z.object({
  name: z.string().min(1).max(255),
})
export type IssueApiKeyInput = z.infer<typeof issueApiKeyInputSchema>

/**
 * A character RFC 3986 never allows unencoded in a URI: anything outside
 * printable ASCII (controls and the space included), plus the printables the
 * grammar excludes — `"`, `<`, `>`, `\`, `^`, `` ` ``, `{`, `|`, `}`.
 */
const FORBIDDEN_URI_CHARACTER = /[^\u0021-\u007e]|["<>\\^`{|}]/

/**
 * The redirect-URI CHARACTER policy, in one place (hard rule 2). RFC 6749
 * §3.1.2 requires redirect_uri to be an absolute RFC 3986 URI, so a client
 * percent-encodes anything outside that grammar — `http://localhost/caf%C3%A9`,
 * never `http://localhost/café`.
 *
 * It is exported because core needs the SAME policy for the one redirect URI
 * this schema never sees: the value presented at /oauth/authorize, which
 * `authorizeRequestSchema` deliberately carries as an opaque bounded string.
 * `\` is why it matters — the WHATWG parser reads it as `/` for an http URL,
 * so `http://localhost\@evil.com/cb` means the path `/@evil.com/cb` while a
 * raw read of the same bytes says `/cb`, and any policy that keys one against
 * the other must refuse it rather than guess.
 */
export function hasForbiddenUriCharacter(value: string): boolean {
  return FORBIDDEN_URI_CHARACTER.test(value)
}

/**
 * Redirect-URI policy for RFC 7591 registration:
 * https is required everywhere except the three RFC 8252 §7.3 loopback hosts
 * (http://localhost, http://127.0.0.1 and the IPv6 literal http://[::1] — any
 * port, since the hostname pattern never sees the port), and a fragment is
 * banned outright (RFC 6749 §3.1.2 — a `#` anywhere in an absolute URI starts
 * one), as is any character outside the RFC 3986 grammar (see
 * hasForbiddenUriCharacter). z.url() validates WITHOUT transforming, so URIs
 * are stored EXACTLY as
 * presented — no normalization — and the authorize endpoint can byte-equality
 * match a presented redirect_uri against the registered list (its one
 * relaxation, RFC 8252 §7.3 loopback ports, is a matching policy in core — not
 * a shape rule here).
 *
 * The hostname pattern is applied to WHATWG `URL.hostname`, so an IPv6 host
 * arrives BRACKETED and already canonicalized: `[0:0:0:0:0:0:0:1]` is read as
 * `[::1]`. Matching the canonical spelling alone therefore admits every
 * spelling of the IPv6 loopback and no other address.
 */
export const redirectUriSchema = z
  .union([
    z.url({ protocol: /^https$/ }).max(2048),
    z.url({ protocol: /^http$/, hostname: /^(localhost|127\.0\.0\.1|\[::1\])$/ }).max(2048),
  ])
  .refine((value) => !value.includes('#'), {
    message: 'redirect_uri must not contain a fragment',
  })
  .refine((value) => !hasForbiddenUriCharacter(value), {
    message: 'redirect_uri must use RFC 3986 URI characters (percent-encode anything else)',
  })

/**
 * RFC 7591 dynamic client registration request (POST /oauth/register) — the
 * single validation boundary for the DCR shape (hard rule 2). It pre-empts the
 * 0005 DB CHECKs: the auth-method enum here makes oauth_clients_auth_method_check
 * unreachable, and core derives the secret from the validated method so the
 * secret-consistency CHECK holds by construction — a violation surfaces as this
 * schema's 400, never a raw pg CHECK failure. token_endpoint_auth_method
 * defaults to client_secret_basic, the RFC 7591 §2 default. Unknown RFC 7591
 * members (grant_types, scope, ...) are stripped, not rejected — v1 supports
 * authorization_code + PKCE only.
 */
export const clientRegistrationInputSchema = z.object({
  redirect_uris: z.array(redirectUriSchema).min(1).max(16),
  token_endpoint_auth_method: tokenEndpointAuthMethodSchema.default('client_secret_basic'),
  client_name: z.string().min(1).max(255).optional(),
})
export type ClientRegistrationInput = z.infer<typeof clientRegistrationInputSchema>

/**
 * OAuth Client ID Metadata Document URL. The client_id stays byte-exact for the
 * document self-match; this schema validates without transforming it.
 *
 * draft-ietf-oauth-client-id-metadata-document-00 §3 requires HTTPS, a real
 * path, no credentials/fragment, and no single-dot or double-dot path segments.
 * Query strings are discouraged by the draft but remain valid.
 */
export const clientIdMetadataUrlSchema = z
  .url({ protocol: /^https$/ })
  .max(2048)
  .superRefine((value, ctx) => {
    // oauth_clients.client_id is UNIQUE-indexed and referenced by grants.
    // URI syntax is ASCII; requiring its wire form avoids a multi-byte value
    // exceeding PostgreSQL's btree index-row limit despite the character cap.
    if (!/^[\x21-\x7e]+$/.test(value)) {
      ctx.addIssue({ code: 'custom', message: 'client_id must use ASCII URI syntax' })
    }
    const authority = value.match(/^https:\/\/(?<authority>[^/?#]+)/i)?.groups?.authority
    if (authority?.includes('@') === true) {
      ctx.addIssue({ code: 'custom', message: 'client_id must not contain credentials' })
    }
    if (value.includes('#')) {
      ctx.addIssue({ code: 'custom', message: 'client_id must not contain a fragment' })
    }
    const rawPath = value.match(/^https:\/\/[^/?#]+(?<path>\/[^?#]*)/i)?.groups?.path
    if (rawPath === undefined || rawPath === '/') {
      ctx.addIssue({ code: 'custom', message: 'client_id must contain a document path' })
    }

    if (rawPath === undefined) return
    for (const rawSegment of rawPath.split('/')) {
      let segment: string
      try {
        segment = decodeURIComponent(rawSegment)
      } catch {
        ctx.addIssue({ code: 'custom', message: 'client_id path must use valid encoding' })
        return
      }
      if (segment === '.' || segment === '..') {
        ctx.addIssue({ code: 'custom', message: 'client_id must not contain dot path segments' })
        return
      }
    }
  })
export type ClientIdMetadataUrl = z.infer<typeof clientIdMetadataUrlSchema>

/**
 * Grant types this AS actually issues for a CIMD public client. A document may
 * advertise more (see the narrowing in clientIdMetadataDocumentSchema); anything
 * outside this set is dropped rather than treated as a malformed document.
 */
export const SUPPORTED_CIMD_GRANT_TYPES = ['authorization_code', 'refresh_token'] as const
export type SupportedCimdGrantType = (typeof SUPPORTED_CIMD_GRANT_TYPES)[number]

/**
 * Client ID Metadata Document — the single structural validation boundary.
 * MCP requires client_id, client_name, and redirect_uris. This first
 * implementation deliberately supports public PKCE clients only; symmetric
 * secrets are impossible with a self-hosted document, and private_key_jwt is a
 * separate auth-method project.
 *
 * Unknown registered metadata members are ignored. Secret-bearing members are
 * rejected explicitly instead of being stripped.
 *
 * The parsed output is always a public client (`token_endpoint_auth_method:
 * 'none'`); see {@link acceptsPublicClientAuth} for which declarations resolve
 * to it. `token_endpoint_auth_methods_supported` is consumed here and never
 * reaches the output.
 */
const cimdDocumentObjectSchema = z.object({
  client_id: clientIdMetadataUrlSchema,
  client_name: z.string().min(1).max(255),
  redirect_uris: z.array(redirectUriSchema).min(1).max(16),
  // The client's PREFERRED method, parsed raw: a preference for a method this AS
  // does not implement is not a malformed document when the client also accepts
  // `none` (below). ChatGPT declares `private_key_jwt` here while listing `none`
  // as supported; rejecting the literal locked it out with a bare invalid_client.
  token_endpoint_auth_method: z.string().min(1).optional(),
  // Not an RFC 7591 member — it is AS metadata vocabulary (RFC 8414) — but it is
  // how ChatGPT's document declares the methods it can fall back to. Same
  // bounding as grant_types: cap the raw array, no per-element length cap.
  token_endpoint_auth_methods_supported: z.array(z.string()).min(1).max(16).optional(),
  // grant_types/response_types advertise what the client MAY use (RFC 7591 §2).
  // A grant this AS does not implement is not a malformed document — it is a
  // grant we simply never issue. MCP's CIMD requirements for an authorization
  // server are to validate that client_id matches the URL, that redirect_uris
  // match, and that the structure is valid JSON with the required fields
  // (client_id, client_name, redirect_uris) — grant_types is not even required.
  // Nothing licenses rejecting the WHOLE document over one unsupported entry,
  // and doing so locked out real clients: claude.ai advertises
  // urn:ietf:params:oauth:grant-type:jwt-bearer alongside the two we support,
  // which failed both the old enum and its max(2) cap.
  //
  // So parse permissively and NARROW to what we implement. The bound stays on
  // the RAW array (unbounded input is the actual risk); the narrowed result is
  // by construction no larger than the supported set. Narrowing to EMPTY is
  // allowed on purpose — usability is a policy question, and the /authorize
  // path already rejects a client without authorization_code, reporting the
  // precise `unsupported_grant_type` instead of a blanket invalid_document.
  grant_types: z
    // No per-element length cap: it would reject BEFORE narrowing, so one long
    // unsupported extension URI would still condemn a document we can otherwise
    // serve — the exact failure this narrowing exists to prevent. Input is
    // already bounded upstream (the resolver caps the fetched document at 5 KiB)
    // and here by the array length, which is what actually needs a bound.
    .array(z.string())
    .min(1)
    .max(16)
    .default(['authorization_code'])
    .transform((values) =>
      values.filter((value): value is SupportedCimdGrantType =>
        (SUPPORTED_CIMD_GRANT_TYPES as readonly string[]).includes(value),
      ),
    ),
  // response_types tolerates EXTRA advertised values but still requires `code`
  // to survive narrowing — unlike grant_types, which may narrow to empty.
  // The asymmetry is deliberate and not stylistic: /authorize already rejects a
  // client without authorization_code (reporting `unsupported_grant_type`),
  // whereas NOTHING downstream consults the client's advertised response_types.
  // Allowing that to narrow to empty would admit a document advertising only
  // `token` and still issue it an authorization code, quietly dropping a
  // constraint the old `z.literal('code')` array enforced. Keep it at the one
  // validation boundary (hard rule 2) rather than adding a route-side check.
  response_types: z
    // No per-element length cap: it would reject BEFORE narrowing, so one long
    // unsupported extension URI would still condemn a document we can otherwise
    // serve — the exact failure this narrowing exists to prevent. Input is
    // already bounded upstream (the resolver caps the fetched document at 5 KiB)
    // and here by the array length, which is what actually needs a bound.
    .array(z.string())
    .min(1)
    .max(16)
    .default(['code'])
    .transform((values) => values.filter((value): value is 'code' => value === 'code'))
    .refine((values) => values.length > 0, {
      message: 'client must advertise the code response type',
    }),
  client_uri: z
    .url({ protocol: /^https$/ })
    .max(2048)
    .optional(),
  logo_uri: z
    .url({ protocol: /^https$/ })
    .max(2048)
    .optional(),
  client_secret: z.never().optional(),
  client_secret_expires_at: z.never().optional(),
})
export const clientIdMetadataDocumentSchema = cimdDocumentObjectSchema
  // Asymmetric with grant_types ON PURPOSE, like response_types: a client that
  // cannot authenticate as `none` would pass /authorize and consent, then fail
  // at /token, which admits CIMD clients only as public. Reject it here.
  .refine(acceptsPublicClientAuth, {
    message: 'client must accept the none token endpoint auth method',
    path: ['token_endpoint_auth_method'],
  })
  .transform(({ token_endpoint_auth_methods_supported: _supported, ...document }) => ({
    ...document,
    token_endpoint_auth_method: 'none' as const,
  }))
export type ClientIdMetadataDocument = z.infer<typeof clientIdMetadataDocumentSchema>

/**
 * Whether a CIMD document lets this AS treat the client as public.
 *
 * When the document lists the methods it supports, that list is authoritative:
 * it must include `none`, whatever the preferred method says. This AS advertises
 * no `private_key_jwt`, so per RFC 8414 a client offering both selects `none`.
 * Without a list, the declared method must be `none` or absent (RFC 7591 §2
 * defaults DCR to client_secret_basic, but a self-hosted document cannot hold a
 * secret, so absence has always meant `none` here).
 */
function acceptsPublicClientAuth(document: {
  token_endpoint_auth_method?: string | undefined
  token_endpoint_auth_methods_supported?: string[] | undefined
}): boolean {
  const supported = document.token_endpoint_auth_methods_supported
  if (supported !== undefined) return supported.includes('none')
  const declared = document.token_endpoint_auth_method
  return declared === undefined || declared === 'none'
}

/** How an OAuth client entered the AS registry/materialized FK table. */
export const oauthClientRegistrationMethodSchema = z.enum([
  'dynamic_registration',
  'client_id_metadata',
])
export type OAuthClientRegistrationMethod = z.infer<typeof oauthClientRegistrationMethodSchema>

/**
 * OAuth scope parameter (RFC 6749 §3.3): space-delimited, case-sensitive. v1
 * issues exactly two scopes (the literals mirror core's
 * MEMORY_READ_SCOPE/MEMORY_WRITE_SCOPE; schema cannot import core by layering),
 * so any other token is rejected at this one boundary rather than minted into
 * a grant the RS would have to second-guess.
 */
const oauthScopeStringSchema = z
  .string()
  .min(1)
  .max(128)
  .refine((value) => value.split(' ').every((s) => s === 'memory:read' || s === 'memory:write'), {
    message: 'scope must be a space-delimited subset of memory:read memory:write',
  })

/** RFC 7636 §4: code_challenge (S256) and code_verifier are 43–128 unreserved chars. */
const PKCE_CHALLENGE_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/

/**
 * GET /oauth/authorize query (OAuth AS) — the single
 * validation boundary for the authorization request shape (hard rule 2).
 * authorization_code + PKCE S256 is the ONLY supported flow, so
 * response_type/code_challenge_method are literals — anything else is a 400
 * before any redirect can be issued. redirect_uri is matched against the
 * registered list in core (policy, not shape — it needs the stored client):
 * byte-exact, except that RFC 8252 §7.3 loopback URIs match ignoring the port.
 */
export const authorizeRequestSchema = z.object({
  client_id: z.string().min(1).max(2048),
  redirect_uri: z.string().min(1).max(2048).optional(),
  response_type: z.literal('code'),
  code_challenge: z.string().regex(PKCE_CHALLENGE_PATTERN),
  code_challenge_method: z.literal('S256'),
  scope: oauthScopeStringSchema.optional(),
  state: z.string().min(1).max(512).optional(),
  resource: z.url().max(2048).optional(),
})
export type AuthorizeRequest = z.infer<typeof authorizeRequestSchema>

/**
 * POST /oauth/authorize body — the combined credentials + consent submission
 * (one form, no separate session infra). The OAuth
 * params ride along as hidden fields and are re-validated here; the credential
 * pair mirrors loginInputSchema's deliberate laxness (wrong creds are a 401,
 * never a 400); csrf_token pairs with the same-site cookie.
 *
 * Issue #506: the form has a second page when the login may authorize other
 * accounts. That page's POST carries no credentials; it carries the
 * `login_proof` the first POST was answered with, and the chosen `account`.
 * So a submission is one of two shapes, credentials or proof, never neither:
 * a body with valid credential fields is read as credentials (a proof beside
 * them is dropped), any other body is read as a proof, and a body with a
 * proof must name the account. Which shape a body parses as grants nothing:
 * the route still verifies the password or the proof.
 */
const consentCommonSchema = authorizeRequestSchema.extend({
  csrf_token: z.string().min(1).max(256),
  // RFC 6749 §4.1.3: GET-time supplied-ness of redirect_uri, carried
  // as a distinct hidden field. The redirect_uri field is ALWAYS present in the
  // POST (the consent form embeds the RESOLVED URI), so presence there can't tell
  // supplied-from-resolved apart — this flag, minted at /authorize, can. '1' when
  // the client supplied redirect_uri; absent/anything else means resolved.
  redirect_uri_was_supplied: z.literal('1').optional(),
})

/** The credentials shape: the first (and, without a picker, only) POST. */
const consentCredentialsSchema = consentCommonSchema.extend({
  email: z.email().max(254).toLowerCase(),
  password: z.string().min(1).max(1024),
  // Issue #506: the account to authorize, when it is not the login itself.
  // Only a shape check here; the server re-resolves it after the credential
  // check and refuses an account the login may not authorize.
  account: z.uuid().optional(),
})

/**
 * The proof shape: the account picker's POST. `login_proof` is an opaque
 * signed token (a compact JWS; only its size is checked here, the server
 * verifies it). `account` is required: the picker preselects nothing.
 */
const consentProofSchema = consentCommonSchema.extend({
  login_proof: z.string().min(1).max(4096),
  account: z.uuid(),
})

export const consentSubmissionSchema = z.union([consentCredentialsSchema, consentProofSchema])
export type ConsentSubmission = z.infer<typeof consentSubmissionSchema>

/**
 * POST /oauth/token body (urlencoded) — the single validation boundary for the
 * token request shape (hard rule 2). Discriminated on grant_type: the two
 * supported grants only (the route maps an unknown grant_type to
 * unsupported_grant_type before parsing). client_secret may arrive in the body
 * (client_secret_post) or via the Basic-auth shim (the compatibility auth
 * helper reads the body only); public clients omit it and are held to PKCE instead.
 * code_verifier is REQUIRED on the code grant — PKCE is mandatory for every
 * client, public or confidential.
 */
const tokenClientAuthShape = {
  client_id: z.string().min(1).max(2048),
  client_secret: z.string().min(1).max(1024).optional(),
}
export const tokenRequestSchema = z.discriminatedUnion('grant_type', [
  z.object({
    grant_type: z.literal('authorization_code'),
    code: z.string().min(1).max(512),
    code_verifier: z.string().regex(PKCE_CHALLENGE_PATTERN),
    redirect_uri: z.string().min(1).max(2048).optional(),
    resource: z.url().max(2048).optional(),
    ...tokenClientAuthShape,
  }),
  z.object({
    grant_type: z.literal('refresh_token'),
    refresh_token: z.string().min(1).max(512),
    scope: oauthScopeStringSchema.optional(),
    resource: z.url().max(2048).optional(),
    ...tokenClientAuthShape,
  }),
])
export type TokenRequest = z.infer<typeof tokenRequestSchema>

/**
 * Path-param validation for DELETE /auth/api-keys/:id — the single validation
 * boundary for the revoke target (hard rule 2). The api_keys.id column is a
 * uuid; a non-uuid param can never match a stored row, so the route treats a
 * parse failure as an unknown id (404) instead of forwarding it to the DB,
 * where the uuid cast would raise a 500 (the 404-on-unknown contract).
 */
export const apiKeyIdSchema = z.uuid()
export type ApiKeyId = z.infer<typeof apiKeyIdSchema>

/**
 * Path-param validation for DELETE /auth/oauth-clients/:clientId — the single
 * validation boundary for the grant-revoke target (hard rule 2).
 * DCR client_id values are UUIDs; CIMD client_id values are HTTPS metadata URLs.
 * Express matches an encoded URL as one path segment and decodes it before this
 * boundary. A malformed value is treated as the idempotent no-live-grant case.
 */
export const oauthClientIdParamSchema = z.union([z.uuid(), clientIdMetadataUrlSchema])
export type OAuthClientIdParam = z.infer<typeof oauthClientIdParamSchema>

/**
 * Longest display label a deployment may store on an account grant (issue
 * #639). The label is shown on the consent page's account picker, to the login
 * the grant belongs to, and in the account's own data export, so keep private
 * notes about the account out of it. The DB CHECK on `account_grants.label` is generated
 * from this constant, so the two cannot drift.
 */
export const MAX_ACCOUNT_GRANT_LABEL_LENGTH = 120

/**
 * An account grant's display label: trimmed, 1 to
 * {@link MAX_ACCOUNT_GRANT_LABEL_LENGTH} characters.
 */
export const accountGrantLabelSchema = z.string().trim().min(1).max(MAX_ACCOUNT_GRANT_LABEL_LENGTH)
