// SPDX-License-Identifier: Apache-2.0
// Direct sign-in disabled for one account, end to end (issue #529).
//
// What must hold with the flag set: the account's own email and password are
// refused on all three credential paths (password sign-in, a reset request, the
// OAuth consent credential step), each indistinguishable from a wrong password
// or an unknown email. Everything already issued keeps working (a session, an
// API key, an OAuth access token and its refresh), and so does a grant another
// login authorizes for the account through the act-as seam. With the flag
// cleared, sign-in works again.

import { createUser, disableLogin, enableLogin } from '@3ngram/core/auth'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  type OAuthConformanceContext,
  ownerPool,
  PASSWORD,
  pkcePair,
  REDIRECT_URI,
  setupConformance,
  type TokenSet,
} from './oauth-conformance.helpers.js'

let ctx: OAuthConformanceContext
let teardown: () => Promise<void>
let account: string
const helperEmail = `login-disabled-helper-${crypto.randomUUID()}@test.local`
let helper: string

let session: string
let apiKey: string
let tokens: TokenSet & { client: { client_id: string; client_secret?: string } }

async function signIn(email: string, password: string): Promise<{ status: number; body: string }> {
  const res = await fetch(`${ctx.baseUrl}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  })
  return { status: res.status, body: await res.text() }
}

async function requestReset(email: string): Promise<{ status: number; body: string }> {
  const res = await fetch(`${ctx.baseUrl}/auth/forgot-password`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email }),
  })
  return { status: res.status, body: await res.text() }
}

/** One challenge for the whole file, so two refusal pages can be compared. */
const CHALLENGE = pkcePair().challenge

/** Submit the consent form with these credentials, for `target` when given. */
async function approve(clientId: string, email: string, password: string, target?: string) {
  const page = await ctx.getConsentPage({
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    code_challenge: CHALLENGE,
    code_challenge_method: 'S256',
  })
  return ctx.submitConsent(
    { ...page.hiddenFields, email, password, ...(target ? { account: target } : {}) },
    page.csrfCookie as string,
  )
}

/** The consent page without its per-request CSRF value. */
const stripCsrf = (html: string) => html.replace(/name="csrf_token" value="[^"]*"/, '')

async function count(table: string, userId: string): Promise<number> {
  const rows = await ownerPool.query(`SELECT 1 FROM ${table} WHERE user_id = $1`, [userId])
  return rows.rowCount ?? 0
}

beforeAll(async () => {
  ;({ ctx, teardown } = await setupConformance({
    extension: {
      capabilities: [],
      register() {},
      // The helper login may authorize a connector for the account.
      resolveActAs: async (login) =>
        login === helper ? [{ tenantId: account, label: 'Account' }] : [],
    },
  }))
  const row = await ownerPool.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [
    ctx.email,
  ])
  account = row.rows[0]?.id as string
  helper = (await createUser(helperEmail, PASSWORD)).id

  // Everything the account holds before its sign-in is disabled.
  const signedIn = await signIn(ctx.email, PASSWORD)
  expect(signedIn.status).toBe(200)
  session = (JSON.parse(signedIn.body) as { token: string }).token
  const key = await fetch(`${ctx.baseUrl}/auth/api-keys`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${session}` },
    body: JSON.stringify({ name: 'before-disable' }),
  })
  expect(key.status).toBe(201)
  apiKey = ((await key.json()) as { key: string }).key
  tokens = await ctx.fullFlow()

  expect(await disableLogin(account)).toBe(true)
})

afterAll(async () => {
  await ownerPool.query('DELETE FROM oauth_tokens WHERE user_id = $1', [account])
  await ownerPool.query('DELETE FROM users WHERE id = $1', [helper])
  await teardown()
})

describe('direct sign-in disabled for an account (issue #529)', () => {
  it('refuses password sign-in exactly like a wrong password', async () => {
    const disabled = await signIn(ctx.email, PASSWORD)
    const wrong = await signIn(helperEmail, 'not-the-password')
    expect(disabled.status).toBe(401)
    expect(disabled).toEqual(wrong)
  })

  it('issues no reset and answers like an unknown email', async () => {
    const disabled = await requestReset(ctx.email)
    const unknown = await requestReset(`nobody-${crypto.randomUUID()}@test.local`)
    expect(disabled.status).toBe(200)
    expect(disabled).toEqual(unknown)
    expect(await count('password_reset_tokens', account)).toBe(0)
  })

  it('refuses the consent credential step exactly like a wrong password', async () => {
    const client = await ctx.registerClient('none')
    const disabled = await approve(client.client_id, ctx.email, PASSWORD)
    const wrong = await approve(client.client_id, helperEmail, 'not-the-password')
    expect(disabled.status).toBe(401)
    expect(stripCsrf(await disabled.text())).toBe(stripCsrf(await wrong.text()))
    const codes = await ownerPool.query('SELECT 1 FROM oauth_codes WHERE client_id = $1', [
      client.client_id,
    ])
    expect(codes.rowCount).toBe(0)
  })

  it('keeps the session, the API key and the OAuth grant working', async () => {
    // A session-authenticated route (the account's key list), then a key one.
    const bySession = await fetch(`${ctx.baseUrl}/auth/api-keys`, {
      headers: { authorization: `Bearer ${session}` },
    })
    expect(bySession.status).toBe(200)
    const byKey = await fetch(`${ctx.baseUrl}/api/v1/me`, { headers: { 'x-api-key': apiKey } })
    expect(byKey.status).toBe(200)
    expect(((await byKey.json()) as { id: string }).id).toBe(account)
    expect(await ctx.mcpStatus(tokens.access_token)).toBe(200)
    const refreshed = await ctx.tokenRequest({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: tokens.client.client_id,
      client_secret: tokens.client.client_secret as string,
    })
    expect(refreshed.status).toBe(200)
    expect(await ctx.mcpStatus(refreshed.json.access_token as string)).toBe(200)
  })

  it('still lets another login authorize a connector for the account', async () => {
    const client = await ctx.registerClient('none')
    const res = await approve(client.client_id, helperEmail, PASSWORD, account)
    expect(res.status).toBe(302)
    const codes = await ownerPool.query<{ user_id: string; actor_user_id: string }>(
      'SELECT user_id, actor_user_id FROM oauth_codes WHERE client_id = $1',
      [client.client_id],
    )
    expect(codes.rows).toEqual([{ user_id: account, actor_user_id: helper }])
  })

  it('signs in again once the flag is cleared', async () => {
    expect(await enableLogin(account)).toBe(true)
    expect((await signIn(ctx.email, PASSWORD)).status).toBe(200)
    const client = await ctx.registerClient('none')
    expect((await approve(client.client_id, ctx.email, PASSWORD)).status).toBe(302)
  })
})
