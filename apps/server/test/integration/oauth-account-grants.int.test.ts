// SPDX-License-Identifier: Apache-2.0
// A deployment's act-as hook built on the account_grants table (issue #639).
// The other consent suites answer from an array in the test; this one answers
// from committed rows through listAccountGrants, the way a deployment does, to
// show the two fit: labels reach the picker, the mint names the granted
// account, and a row withdrawn between the two pages refuses the choice.
//
// Grants are written with the definer functions on the owner connection (no
// tenant bound), since apps/server has no @3ngram/db dependency.
import { createUser, listAccountGrants } from '@3ngram/core/auth'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  type OAuthConformanceContext,
  ownerPool,
  PASSWORD,
  pkcePair,
  REDIRECT_URI,
  setupConformance,
} from './oauth-conformance.helpers.js'

let ctx: OAuthConformanceContext
let teardown: () => Promise<void>
let loginA: string
let accountB: string
let unverifiedC: string
const LABEL = 'Team <B>'

const grant = (account: string, label: string) =>
  ownerPool.query('SELECT auth_grant_account($1, $2, $3)', [loginA, account, label])
const withdraw = (account: string) =>
  ownerPool.query('SELECT auth_withdraw_account($1, $2)', [loginA, account])

beforeAll(async () => {
  ;({ ctx, teardown } = await setupConformance({
    extension: {
      capabilities: [],
      register() {},
      resolveActAs: async (login) =>
        (await listAccountGrants(login)).map((g) => ({
          tenantId: g.accountUserId,
          label: g.label,
        })),
    },
  }))
  const a = await ownerPool.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [
    ctx.email,
  ])
  loginA = a.rows[0]?.id as string
  accountB = (await createUser(`grants-b-${crypto.randomUUID()}@test.local`, PASSWORD)).id
  unverifiedC = (await createUser(`grants-c-${crypto.randomUUID()}@test.local`, PASSWORD)).id
  await ownerPool.query('UPDATE users SET email_verified_at = now() WHERE id = ANY($1)', [
    [accountB, unverifiedC],
  ])
  await grant(accountB, LABEL)
  await grant(unverifiedC, 'Unverified')
  // A grant needs a verified email, so C loses it after its grant.
  await ownerPool.query('UPDATE users SET email_verified_at = NULL WHERE id = $1', [unverifiedC])
})

afterAll(async () => {
  await ownerPool.query('DELETE FROM oauth_tokens WHERE user_id = ANY($1)', [
    [accountB, unverifiedC],
  ])
  await ownerPool.query('DELETE FROM users WHERE id = ANY($1)', [[accountB, unverifiedC]])
  await teardown()
})

interface Page {
  status: number
  html: string
  fields: Record<string, string>
  csrfCookie: string
}

/** Sign in as login A with no account named, and read the page that answers. */
async function signIn(clientId: string, challenge: string): Promise<Page> {
  const form = await ctx.getConsentPage({
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    code_challenge: challenge,
    code_challenge_method: 'S256',
  })
  const res = await ctx.submitConsent(
    { ...form.hiddenFields, email: ctx.email, password: PASSWORD },
    form.csrfCookie as string,
  )
  const html = await res.text()
  return {
    status: res.status,
    html,
    fields: Object.fromEntries(
      [...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((m) => [
        m[1] as string,
        (m[2] as string).replaceAll('&amp;', '&'),
      ]),
    ),
    csrfCookie: /oauth_csrf=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')?.[1] as string,
  }
}

const choose = (page: Page, account: string) =>
  ctx.submitConsent({ ...page.fields, account }, page.csrfCookie)

async function codes(clientId: string) {
  const rows = await ownerPool.query<{ user_id: string; actor_user_id: string | null }>(
    'SELECT user_id, actor_user_id FROM oauth_codes WHERE client_id = $1',
    [clientId],
  )
  return rows.rows
}

describe('consent with a hook built on account_grants (issue #639)', () => {
  it('lists the granted, verified account with its label and leaves out the unverified one', async () => {
    const client = await ctx.registerClient('none')
    const page = await signIn(client.client_id, pkcePair().challenge)
    expect(page.status).toBe(200)
    const choices = [...page.html.matchAll(/type="radio" name="account" value="([^"]+)"/g)].map(
      (m) => m[1],
    )
    expect(choices).toEqual([loginA, accountB])
    expect(page.html).toContain('Team &lt;B&gt;')
    expect(page.html).not.toContain('Unverified')
    expect(await codes(client.client_id)).toEqual([])
  })

  it('mints for the granted account with the login as actor', async () => {
    const client = await ctx.registerClient('none')
    const page = await signIn(client.client_id, pkcePair().challenge)
    expect((await choose(page, accountB)).status).toBe(302)
    expect(await codes(client.client_id)).toEqual([{ user_id: accountB, actor_user_id: loginA }])
  })

  it('refuses the unverified account and an account never granted', async () => {
    const client = await ctx.registerClient('none')
    const page = await signIn(client.client_id, pkcePair().challenge)
    for (const account of [unverifiedC, crypto.randomUUID()]) {
      const res = await choose(page, account)
      expect(res.status).toBe(403)
      expect(await res.json()).toEqual({ error: 'access_denied' })
    }
    expect(await codes(client.client_id)).toEqual([])
  })

  it('refuses a grant withdrawn between the two pages, and shows no picker after it', async () => {
    const client = await ctx.registerClient('none')
    const page = await signIn(client.client_id, pkcePair().challenge)
    await withdraw(accountB)
    try {
      const res = await choose(page, accountB)
      expect(res.status).toBe(403)
      expect(await res.json()).toEqual({ error: 'access_denied' })
      expect(await codes(client.client_id)).toEqual([])
      // Nothing left to choose between (the other grant is unverified): one step.
      const again = await ctx.registerClient('none')
      expect((await signIn(again.client_id, pkcePair().challenge)).status).toBe(302)
    } finally {
      await grant(accountB, LABEL)
    }
  })
})
