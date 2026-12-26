// SPDX-License-Identifier: Apache-2.0
// The account picker on the consent page, end to end (issue #506, step 3).
//
// A login that may authorize other accounts and names none gets a second page
// instead of a code. That page's POST carries a signed login proof in place of
// the credentials. What must hold: nothing is minted before the choice; the
// choice is re-resolved, so the form alone never selects an account; a proof
// that does not hold (forged, expired, moved to another request, older than a
// password change, for a login whose sign-in is disabled) is answered exactly
// like a wrong password and mints nothing; and the one-step POST that already
// names an account is unchanged.

import { loadOAuthConfig } from '@3ngram/config'
import { createUser, type LoginHandle, signLoginProof, verifyLogin } from '@3ngram/core/auth'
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
let outsider: string
const outsiderEmail = `picker-outsider-${crypto.randomUUID()}@test.local`
const selfOnlyEmail = `picker-self-${crypto.randomUUID()}@test.local`
let selfOnly: string
const LABEL = 'Team <B> & "co"'
/** What the deployment grants login A. `selfOnly` is granted only itself. */
let granted: string[] = []
let hookCalls = 0
let hookFails = false

beforeAll(async () => {
  ;({ ctx, teardown } = await setupConformance({
    extension: {
      capabilities: [],
      register() {},
      resolveActAs: async (login) => {
        hookCalls += 1
        if (hookFails) throw new Error('resolver down')
        if (login === loginA) return granted.map((tenantId) => ({ tenantId, label: LABEL }))
        if (login === selfOnly) return [{ tenantId: selfOnly.toUpperCase(), label: 'Me' }]
        return []
      },
    },
  }))
  const a = await ownerPool.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [
    ctx.email,
  ])
  loginA = a.rows[0]?.id as string
  accountB = (await createUser(`picker-b-${crypto.randomUUID()}@test.local`, PASSWORD)).id
  outsider = (await createUser(outsiderEmail, PASSWORD)).id
  selfOnly = (await createUser(selfOnlyEmail, PASSWORD)).id
  granted = [accountB]
})

afterAll(async () => {
  await ownerPool.query('DELETE FROM oauth_tokens WHERE user_id = ANY($1)', [
    [accountB, outsider, selfOnly],
  ])
  await ownerPool.query('DELETE FROM users WHERE id = ANY($1)', [[accountB, outsider, selfOnly]])
  await teardown()
})

interface Page {
  status: number
  html: string
  fields: Record<string, string>
  csrfCookie: string
  cacheControl: string | null
}

async function readPage(res: Response): Promise<Page> {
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
    cacheControl: res.headers.get('cache-control'),
  }
}

/** GET the consent form and POST credentials with no account. */
async function signIn(
  clientId: string,
  challenge: string,
  email = ctx.email,
  extras: Record<string, string> = {},
): Promise<Response> {
  const form = await ctx.getConsentPage({
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    ...extras,
  })
  return ctx.submitConsent(
    { ...form.hiddenFields, email, password: PASSWORD },
    form.csrfCookie as string,
  )
}

/** Sign in as login A and return the picker page. */
async function picker(clientId: string, challenge: string): Promise<Page> {
  const page = await readPage(await signIn(clientId, challenge))
  expect(page.status).toBe(200)
  expect(page.fields.login_proof).toBeDefined()
  return page
}

const choose = (page: Page, account: string, overrides: Record<string, string> = {}) =>
  ctx.submitConsent({ ...page.fields, account, ...overrides }, page.csrfCookie)

async function codes(clientId: string) {
  const rows = await ownerPool.query<{ user_id: string; actor_user_id: string | null }>(
    'SELECT user_id, actor_user_id FROM oauth_codes WHERE client_id = $1 ORDER BY created_at',
    [clientId],
  )
  return rows.rows
}

/** The answer a wrong password gets: the credential form, 401, nothing carried over. */
async function expectWrongPasswordAnswer(res: Response, clientId: string): Promise<void> {
  const page = await readPage(res)
  expect(page.status).toBe(401)
  expect(page.html).toContain('Invalid email or password.')
  expect(page.html).toContain('name="password"')
  expect(page.fields.login_proof).toBeUndefined()
  expect(page.fields.account).toBeUndefined()
  expect(page.html).not.toContain('type="radio"')
  expect(await codes(clientId)).toEqual([])
}

describe('the account picker on consent (issue #506)', () => {
  it('answers correct credentials with the picker and mints nothing yet', async () => {
    const client = await ctx.registerClient('none')
    const page = await picker(client.client_id, pkcePair().challenge)

    expect(await codes(client.client_id)).toEqual([])
    expect(page.cacheControl).toBe('no-store')
    expect(page.html).not.toContain('name="password"')
    expect(page.html).not.toContain('name="email"')
    expect(page.fields.account).toBeUndefined()
    expect(page.fields.client_id).toBe(client.client_id)
    expect(page.csrfCookie).toBe(page.fields.csrf_token)

    // Own account first, then the granted one; nothing preselected; the
    // deployment's label is escaped.
    const choices = [...page.html.matchAll(/type="radio" name="account" value="([^"]+)"/g)].map(
      (m) => m[1],
    )
    expect(choices).toEqual([loginA, accountB])
    expect(page.html).not.toMatch(/\bchecked\b/)
    expect(page.html).toContain(`Your own account (${ctx.email})`)
    expect(page.html).toContain('Team &lt;B&gt; &amp; &quot;co&quot;')
    expect(page.html).not.toContain(LABEL)
  })

  it('mints for the chosen account with the login as actor, and the code exchanges', async () => {
    const client = await ctx.registerClient('none')
    const { verifier, challenge } = pkcePair()
    const page = await picker(client.client_id, challenge)
    const res = await choose(page, accountB)
    expect(res.status).toBe(302)
    expect(await codes(client.client_id)).toEqual([{ user_id: accountB, actor_user_id: loginA }])

    const code = new URL(res.headers.get('location') as string).searchParams.get('code') as string
    const token = await ctx.tokenRequest({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT_URI,
      client_id: client.client_id,
    })
    expect(token.status).toBe(200)
    const family = await ownerPool.query<{ user_id: string; actor_user_id: string | null }>(
      'SELECT DISTINCT user_id, actor_user_id FROM oauth_tokens WHERE client_id = $1',
      [client.client_id],
    )
    expect(family.rows).toEqual([{ user_id: accountB, actor_user_id: loginA }])
  })

  it('mints for the login itself, without an actor, when it picks its own account', async () => {
    const client = await ctx.registerClient('none')
    const page = await picker(client.client_id, pkcePair().challenge)
    // The resolver never returns A's own id: choosing it needs no grant.
    expect((await choose(page, loginA.toUpperCase())).status).toBe(302)
    expect(await codes(client.client_id)).toEqual([{ user_id: loginA, actor_user_id: null }])
  })

  it('carries state through both pages', async () => {
    const client = await ctx.registerClient('none')
    const { challenge } = pkcePair()
    const first = await signIn(client.client_id, challenge, ctx.email, { state: 'st&ate=1' })
    const page = await readPage(first)
    expect(page.fields.state).toBe('st&ate=1')
    const res = await choose(page, accountB)
    expect(res.status).toBe(302)
    expect(new URL(res.headers.get('location') as string).searchParams.get('state')).toBe(
      'st&ate=1',
    )
  })

  it('shows no picker to a login with nothing to choose between', async () => {
    const client = await ctx.registerClient('none')
    // No accounts granted, and a resolver that returns only the login itself.
    for (const [email, id] of [
      [outsiderEmail, outsider],
      [selfOnlyEmail, selfOnly],
    ] as const) {
      const res = await signIn(client.client_id, pkcePair().challenge, email)
      expect(res.status).toBe(302)
      expect((await codes(client.client_id)).at(-1)).toEqual({ user_id: id, actor_user_id: null })
    }
  })

  it('keeps the one-step POST that already names the account', async () => {
    const client = await ctx.registerClient('none')
    const form = await ctx.getConsentPage({
      client_id: client.client_id,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      code_challenge: pkcePair().challenge,
      code_challenge_method: 'S256',
    })
    const res = await ctx.submitConsent(
      { ...form.hiddenFields, email: ctx.email, password: PASSWORD, account: accountB },
      form.csrfCookie as string,
    )
    expect(res.status).toBe(302)
    expect(await codes(client.client_id)).toEqual([{ user_id: accountB, actor_user_id: loginA }])
  })

  it('re-resolves the choice: an account outside the grant gets the one refusal', async () => {
    const client = await ctx.registerClient('none')
    const page = await picker(client.client_id, pkcePair().challenge)
    for (const account of [outsider, crypto.randomUUID()]) {
      const res = await choose(page, account)
      expect(res.status).toBe(403)
      expect(await res.json()).toEqual({ error: 'access_denied' })
    }
    expect(await codes(client.client_id)).toEqual([])
  })

  it('refuses a choice the deployment withdrew between the two pages', async () => {
    const client = await ctx.registerClient('none')
    const page = await picker(client.client_id, pkcePair().challenge)
    granted = []
    try {
      expect((await choose(page, accountB)).status).toBe(403)
      expect(await codes(client.client_id)).toEqual([])
    } finally {
      granted = [accountB]
    }
  })

  it('answers a proof that does not hold like a wrong password', async () => {
    const client = await ctx.registerClient('none')
    const { challenge } = pkcePair()
    const page = await picker(client.client_id, challenge)
    const proof = page.fields.login_proof as string
    const [header, payload, signature] = proof.split('.') as [string, string, string]
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as { sub: string }
    const forged = Buffer.from(JSON.stringify({ ...claims, sub: outsider })).toString('base64url')

    const attempts: Record<string, Record<string, string>> = {
      garbage: { login_proof: 'not-a-proof' },
      'another subject under the old signature': {
        login_proof: `${header}.${forged}.${signature}`,
      },
      'another PKCE challenge': { code_challenge: pkcePair().challenge },
      'another scope': { scope: 'memory:read' },
      'a state the first page did not have': { state: 'added' },
      'the supplied-redirect flag removed': { redirect_uri_was_supplied: '' },
    }
    for (const [name, overrides] of Object.entries(attempts)) {
      const fields = { ...page.fields, account: accountB, ...overrides }
      if (fields.redirect_uri_was_supplied === '') delete fields.redirect_uri_was_supplied
      const res = await ctx.submitConsent(fields, page.csrfCookie)
      await expectWrongPasswordAnswer(res, client.client_id).catch((error: unknown) => {
        throw new Error(`${name}: ${String(error)}`)
      })
    }
    // The untouched proof still holds, so each refusal above was for its one change.
    expect((await choose(page, accountB)).status).toBe(302)
  })

  it('refuses a proof moved to another client', async () => {
    const first = await ctx.registerClient('none')
    const second = await ctx.registerClient('none')
    const { challenge } = pkcePair()
    const page = await picker(first.client_id, challenge)
    const res = await choose(page, accountB, { client_id: second.client_id })
    await expectWrongPasswordAnswer(res, second.client_id)
    expect(await codes(first.client_id)).toEqual([])
  })

  it('refuses an expired proof, and accepts the same proof signed just now', async () => {
    const client = await ctx.registerClient('none')
    const { challenge } = pkcePair()
    const page = await picker(client.client_id, challenge)
    // The only way to a login a proof can be signed for: the credential check.
    // A look-alike built from the stored hash is refused (issue #574).
    const login = (await verifyLogin(ctx.email, PASSWORD)) as LoginHandle
    expect(Object.keys(login)).toEqual(['userId'])
    const stored = await ownerPool.query<{ password_hash: string }>(
      'SELECT password_hash FROM users WHERE id = $1',
      [loginA],
    )
    const lookAlike = { userId: loginA, passwordHash: stored.rows[0]?.password_hash as string }
    const request = {
      clientId: client.client_id,
      redirectUri: REDIRECT_URI,
      redirectUriSupplied: true,
      codeChallenge: challenge,
      scope: undefined,
      state: undefined,
    }
    const config = loadOAuthConfig()
    await expect(
      signLoginProof(lookAlike as unknown as LoginHandle, request, config),
    ).rejects.toThrow('not a verified login')
    const expired = await signLoginProof(login, request, config, new Date(Date.now() - 301_000))
    await expectWrongPasswordAnswer(
      await choose(page, accountB, { login_proof: expired }),
      client.client_id,
    )
    // Same inputs, signed now: the route binds the request exactly as core does.
    const fresh = await signLoginProof(login, request, config)
    expect((await choose(page, accountB, { login_proof: fresh })).status).toBe(302)
  })

  it('mints nothing when the password changes between the two pages (issue #567)', async () => {
    const client = await ctx.registerClient('none')
    const page = await picker(client.client_id, pkcePair().challenge)
    const before = await ownerPool.query<{ password_hash: string }>(
      'SELECT password_hash FROM users WHERE id = $1',
      [loginA],
    )
    await ownerPool.query("UPDATE users SET password_hash = 'moved' WHERE id = $1", [loginA])
    try {
      await expectWrongPasswordAnswer(await choose(page, accountB), client.client_id)
      await expectWrongPasswordAnswer(await choose(page, loginA), client.client_id)
    } finally {
      await ownerPool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [
        before.rows[0]?.password_hash,
        loginA,
      ])
    }
    // The old proof holds again only because the test restored the old hash.
    expect((await choose(page, accountB)).status).toBe(302)
  })

  it('mints nothing when sign-in is disabled between the two pages (issue #529)', async () => {
    const client = await ctx.registerClient('none')
    const page = await picker(client.client_id, pkcePair().challenge)
    await ownerPool.query('UPDATE users SET login_disabled_at = now() WHERE id = $1', [loginA])
    try {
      // One answer whatever was chosen (granted, not granted, unknown, own),
      // and the resolver is not asked on behalf of a disabled login.
      const before = hookCalls
      for (const account of [accountB, outsider, crypto.randomUUID(), loginA]) {
        await expectWrongPasswordAnswer(await choose(page, account), client.client_id)
      }
      expect(hookCalls).toBe(before)
    } finally {
      await ownerPool.query('UPDATE users SET login_disabled_at = NULL WHERE id = $1', [loginA])
    }
    // Re-enabled, the same proof holds: each refusal above was for the flag.
    expect((await choose(page, accountB)).status).toBe(302)
  })

  it('holds the picker POST to the client, redirect and resource checks', async () => {
    const client = await ctx.registerClient('none')
    const page = await picker(client.client_id, pkcePair().challenge)
    const refusals: [Record<string, string>, number, string][] = [
      [{ client_id: crypto.randomUUID() }, 400, 'invalid_client'],
      [{ redirect_uri: 'https://other.example/cb' }, 400, 'invalid_client'],
      [{ resource: 'https://other.example/mcp' }, 400, 'invalid_target'],
    ]
    for (const [overrides, status, error] of refusals) {
      const res = await choose(page, accountB, overrides)
      expect(res.status).toBe(status)
      expect(((await res.json()) as { error: string }).error).toBe(error)
    }
    expect(await codes(client.client_id)).toEqual([])
  })

  it('fails the consent, minting nothing, when the resolver throws', async () => {
    const client = await ctx.registerClient('none')
    const page = await picker(client.client_id, pkcePair().challenge)
    hookFails = true
    try {
      // Deciding whether to show the picker: this now fails a consent that
      // names no account, including one from a login granted nothing.
      for (const email of [ctx.email, outsiderEmail]) {
        expect((await signIn(client.client_id, pkcePair().challenge, email)).status).toBe(500)
      }
      // Re-resolving the choice.
      expect((await choose(page, accountB)).status).toBe(500)
    } finally {
      hookFails = false
    }
    expect(await codes(client.client_id)).toEqual([])
    // With the resolver back, the same page mints: each 500 was the resolver's.
    expect((await choose(page, accountB)).status).toBe(302)
  })

  it('holds the picker POST to the CSRF pair and to the schema', async () => {
    const client = await ctx.registerClient('none')
    const page = await picker(client.client_id, pkcePair().challenge)
    const wrongCookie = await ctx.submitConsent({ ...page.fields, account: accountB }, 'other')
    expect(wrongCookie.status).toBe(403)
    expect(await wrongCookie.json()).toEqual({ error: 'invalid_request' })
    // A proof with no account chosen is not a submission at all.
    const noAccount = await ctx.submitConsent({ ...page.fields }, page.csrfCookie)
    expect(noAccount.status).toBe(400)
    expect(await codes(client.client_id)).toEqual([])
  })

  it('accepts the same proof again within its lifetime (the accepted limit: not single use)', async () => {
    const client = await ctx.registerClient('none')
    const page = await picker(client.client_id, pkcePair().challenge)
    expect((await choose(page, accountB)).status).toBe(302)
    expect((await choose(page, loginA)).status).toBe(302)
    // Both codes are bound to the one PKCE challenge the proof is bound to.
    expect(await codes(client.client_id)).toEqual([
      { user_id: accountB, actor_user_id: loginA },
      { user_id: loginA, actor_user_id: null },
    ])
  })
})
