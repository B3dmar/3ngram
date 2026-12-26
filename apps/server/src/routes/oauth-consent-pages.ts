// SPDX-License-Identifier: Apache-2.0
// The two server-rendered pages of /oauth/authorize: the combined
// credentials + consent form, and the account picker a login sees when it may
// authorize other accounts (issue #506). HTML only: no request handling, no
// policy. Every interpolated value is escaped here.
import {
  type ActAsTarget,
  MEMORY_READ_SCOPE,
  MEMORY_WRITE_SCOPE,
  type OAuthClientInformation,
} from '@3ngram/core/auth'
import type { AuthorizeRequest } from '@3ngram/schema'

/** The authorize params, plus the account a consent POST asked for (re-renders only). */
export type ConsentParams = AuthorizeRequest & { account?: string | undefined }

/** What both pages show and carry: the client, the request, the CSRF field. */
export interface ConsentView {
  client: OAuthClientInformation
  params: ConsentParams
  redirectUri: string
  redirectUriSupplied: boolean
  csrfToken: string
  error?: string
}

/** The picker: the consent view plus who signed in and what they may choose. */
export interface AccountPickerView extends ConsentView {
  /** The signed-in login: its id and the email it typed. */
  login: { userId: string; email: string }
  /** The other accounts this login may authorize; the login's own is listed first. */
  targets: readonly ActAsTarget[]
  /** Signed by core; stands in for the credentials on the picker's POST. */
  loginProof: string
}

const STYLE = `body{font-family:system-ui,sans-serif;max-width:26rem;margin:4rem auto;padding:0 1rem;color:#1a1a1a}
label{display:block;margin:.75rem 0 .25rem}input{width:100%;padding:.5rem;box-sizing:border-box}
button{margin-top:1rem;padding:.6rem 1.2rem;cursor:pointer}.host{color:#555}.error{color:#b00020}
fieldset{border:0;padding:0;margin:1rem 0 0}legend{font-weight:600;padding:0}
.choice input{width:auto;margin-right:.5rem}`

/** Escape a value for interpolation into HTML text or a double-quoted attribute. */
function escapeHtml(value: string): string {
  const map: Record<string, string> = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }
  return value.replace(/[&<>"']/g, (c) => map[c] as string)
}

/**
 * Serialize the OAuth request params as hidden fields (escaped; absent =
 * omitted), plus `extra`. Only the fields named here are ever written, so a
 * login proof in `view.params` is never echoed into a re-rendered form.
 */
function hiddenFields(view: ConsentView, extra: Record<string, string | undefined>): string {
  const { params } = view
  const fields: Record<string, string | undefined> = {
    client_id: params.client_id,
    redirect_uri: view.redirectUri,
    // RFC 6749 §4.1.3: the redirect_uri field above carries the
    // RESOLVED URI, so its presence in the POST cannot reveal whether the client
    // SUPPLIED redirect_uri at /authorize. Mint that fact here, GET-time, into a
    // distinct field the POST reads back (see resolveConsentTarget).
    redirect_uri_was_supplied: view.redirectUriSupplied ? '1' : undefined,
    response_type: params.response_type,
    code_challenge: params.code_challenge,
    code_challenge_method: params.code_challenge_method,
    scope: params.scope,
    state: params.state,
    resource: params.resource,
    ...extra,
    csrf_token: view.csrfToken,
  }
  return Object.entries(fields)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .map(([name, value]) => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`)
    .join('\n      ')
}

function clientMetadataHost(clientId: string): string | undefined {
  try {
    const url = new URL(clientId)
    return url.protocol === 'https:' ? url.host : undefined
  } catch {
    return undefined
  }
}

/** The page shell and the "who is asking for what" paragraph both pages open with. */
function page(view: ConsentView, heading: string, body: string): string {
  const scopes = view.params.scope ?? `${MEMORY_READ_SCOPE} ${MEMORY_WRITE_SCOPE}`
  const scopeItems = scopes
    .split(' ')
    .map((s) => `<li><code>${escapeHtml(s)}</code></li>`)
    .join('')
  const errorLine = view.error === undefined ? '' : `<p class="error">${escapeHtml(view.error)}</p>`
  const metadataHost = clientMetadataHost(view.client.client_id)
  const clientIdentity =
    metadataHost === undefined ? '' : `metadata from ${escapeHtml(metadataHost)}; `
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Authorize ${escapeHtml(view.client.client_name)} — 3ngram</title>
<style>${STYLE}</style></head>
<body>
  <h1>${heading}</h1>
  <p><strong>${escapeHtml(view.client.client_name)}</strong>
  <span class="host">(${clientIdentity}redirects to ${escapeHtml(new URL(view.redirectUri).host)})</span>
  is requesting access to your 3ngram memory:</p>
  <ul>${scopeItems}</ul>
  ${errorLine}
  ${body}
</body></html>`
}

/** Render the combined credentials + consent page (client name, redirect HOST, scopes). */
export function renderConsentPage(view: ConsentView): string {
  // Issue #506: a form re-rendered after a credentials POST (wrong password,
  // unverified email) keeps the account that POST asked for, so the retry
  // cannot fall back to the login's own account. Never on the GET form, and
  // not after a login proof that no longer holds: the route drops the account
  // there, so signing in again asks the resolver afresh and leads back to the
  // picker (or, when nothing is granted any more, to the login's own account).
  return page(
    view,
    'Authorize access',
    `<form method="post" action="/oauth/authorize">
      ${hiddenFields(view, { account: view.params.account })}
      <label for="email">Email</label>
      <input id="email" name="email" type="email" autocomplete="username" required>
      <label for="password">Password</label>
      <input id="password" name="password" type="password" autocomplete="current-password" required>
      <button type="submit">Sign in &amp; approve</button>
  </form>`,
  )
}

/**
 * Render the account picker (issue #506): the login's own account first, then
 * the accounts it may authorize, nothing preselected. The choice is a radio
 * named `account`; the hidden `login_proof` replaces the credentials. Labels
 * come from the deployment and are escaped like everything else.
 */
export function renderAccountPickerPage(view: AccountPickerView): string {
  const choice = (id: string, label: string): string =>
    `<label class="choice"><input type="radio" name="account" value="${escapeHtml(id)}" required>${escapeHtml(label)}</label>`
  const choices = [
    choice(view.login.userId, `Your own account (${view.login.email})`),
    ...view.targets.map((target) => choice(target.tenantId, target.label)),
  ].join('\n        ')
  return page(
    view,
    'Choose an account',
    `<form method="post" action="/oauth/authorize">
      ${hiddenFields(view, { login_proof: view.loginProof })}
      <fieldset>
        <legend>Connect this client to</legend>
        ${choices}
      </fieldset>
      <button type="submit">Approve</button>
  </form>`,
  )
}
