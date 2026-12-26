// SPDX-License-Identifier: Apache-2.0
// Authorizing a connector for another account, end to end (issue #506, the
// seam): an extension's resolveActAs lets login A approve a grant whose subject
// is account B. Real consent POST, real token endpoint, real RS and MCP stack.
//
// What must hold: the token's account is B everywhere a caller can observe it;
// every row of the token family names A as the actor; limits resolve for B,
// never A; and a login the resolver does not grant B gets one refusal and no
// code, whether B exists or not.

import { contentDigest, setLogDestination } from '@3ngram/config'
import { deleteAccount } from '@3ngram/core'
import { createUser, revokeActorGrant } from '@3ngram/core/auth'
import type { CallToolResult } from '@modelcontextprotocol/client'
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
const outsiderEmail = `act-as-outsider-${crypto.randomUUID()}@test.local`
const limitsResolvedFor: string[] = []
/** What the deployment's policy grants login A; nobody else is granted anything. */
const granted: string[] = []
/** Runs inside the hook: after the credential check, before the code is minted. */
let duringResolve: () => Promise<unknown> = async () => undefined

const logLines: Array<Record<string, unknown>> = []
/** The last account-refusal line, without pino's and the request context's own fields. */
function refusalLine(): Record<string, unknown> {
  const line = logLines.filter((l) => l.outcome === 'access_denied').at(-1) ?? {}
  const { level, time, pid, hostname, msg, request_id, surface, ...fields } = line
  expect(msg).toBe('oauth: authorize endpoint')
  return fields
}

beforeAll(async () => {
  setLogDestination({
    write(chunk: string) {
      logLines.push(JSON.parse(chunk) as Record<string, unknown>)
    },
  })
  ;({ ctx, teardown } = await setupConformance({
    extension: {
      capabilities: [],
      register() {},
      resolveActAs: async (login) => {
        // Answer from the state before the pause, like a hook whose read
        // preceded a withdrawal.
        const answer =
          login === loginA ? granted.map((tenantId) => ({ tenantId, label: 'Account' })) : []
        await duringResolve()
        return answer
      },
      resolveLimits: async (userId) => {
        limitsResolvedFor.push(userId)
        return {}
      },
    },
  }))
  const a = await ownerPool.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [
    ctx.email,
  ])
  loginA = a.rows[0]?.id as string
  accountB = (await createUser(`act-as-b-${crypto.randomUUID()}@test.local`, PASSWORD)).id
  granted.push(accountB)
  await createUser(outsiderEmail, PASSWORD)
})

afterAll(async () => {
  setLogDestination()
  await ownerPool.query('DELETE FROM oauth_tokens WHERE user_id = $1', [accountB])
  await ownerPool.query('DELETE FROM users WHERE id = $1 OR email = $2', [accountB, outsiderEmail])
  await teardown()
})

/** Submit the consent form as `email`, asking for `account` when given. */
async function approve(clientId: string, challenge: string, email: string, account?: string) {
  const page = await ctx.getConsentPage({
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    code_challenge: challenge,
    code_challenge_method: 'S256',
  })
  return ctx.submitConsent(
    { ...page.hiddenFields, email, password: PASSWORD, ...(account ? { account } : {}) },
    page.csrfCookie as string,
  )
}

async function codeRows(clientId: string): Promise<number> {
  const rows = await ownerPool.query('SELECT 1 FROM oauth_codes WHERE client_id = $1', [clientId])
  return rows.rowCount ?? 0
}

describe('authorizing a connector for another account (issue #506)', () => {
  it('mints a grant whose account is B and whose actor is A, through refresh', async () => {
    const client = await ctx.registerClient('none')
    const { verifier, challenge } = pkcePair()
    const res = await approve(client.client_id, challenge, ctx.email, accountB)
    expect(res.status).toBe(302)
    const code = new URL(res.headers.get('location') as string).searchParams.get('code') as string

    const first = await ctx.tokenRequest({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT_URI,
      client_id: client.client_id,
    })
    expect(first.status).toBe(200)
    const refreshed = await ctx.tokenRequest({
      grant_type: 'refresh_token',
      refresh_token: first.json.refresh_token as string,
      client_id: client.client_id,
    })
    expect(refreshed.status).toBe(200)

    // The export names who may authorize B (#653): the actor's token never reads it.
    const exported = await fetch(`${ctx.baseUrl}/api/v1/export`, {
      headers: { authorization: `Bearer ${refreshed.json.access_token as string}` },
    })
    expect(exported.status).toBe(401)

    const mcp = await ctx.connectMcp(refreshed.json.access_token as string)
    try {
      const env = (await mcp.callTool({
        name: 'describe_environment',
        arguments: {},
      })) as CallToolResult
      expect((env.structuredContent as { account: { id: string } }).account.id).toBe(accountB)
      const written = (await mcp.callTool({
        name: 'remember',
        arguments: { memoryType: 'note', topic: 'act-as', content: 'written through the grant' },
      })) as CallToolResult
      expect(written.isError).toBeFalsy()
    } finally {
      await mcp.close()
    }

    const owners = await ownerPool.query<{ user_id: string }>(
      'SELECT user_id FROM memories WHERE user_id = ANY($1)',
      [[loginA, accountB]],
    )
    expect(owners.rows.map((r) => r.user_id)).toEqual([accountB])

    const family = await ownerPool.query<{ user_id: string; actor_user_id: string | null }>(
      'SELECT user_id, actor_user_id FROM oauth_tokens WHERE client_id = $1',
      [client.client_id],
    )
    expect(family.rows).toHaveLength(4)
    for (const row of family.rows) {
      expect(row).toEqual({ user_id: accountB, actor_user_id: loginA })
    }
    expect(limitsResolvedFor).toContain(accountB)
    expect(limitsResolvedFor).not.toContain(loginA)
  })

  it('leaves a login approving for itself without an actor', async () => {
    // A login the hook grants nothing: one step, as with no hook. (Login A,
    // which may authorize B, gets the account picker here instead; that path
    // is oauth-account-picker.int.test.ts.)
    const client = await ctx.registerClient('none')
    const { challenge } = pkcePair()
    expect((await approve(client.client_id, challenge, outsiderEmail)).status).toBe(302)
    const codes = await ownerPool.query<{ email: string; actor_user_id: string | null }>(
      `SELECT u.email, c.actor_user_id FROM oauth_codes c JOIN users u ON u.id = c.user_id
       WHERE c.client_id = $1`,
      [client.client_id],
    )
    expect(codes.rows).toEqual([{ email: outsiderEmail, actor_user_id: null }])
  })

  it('gives one refusal and no code for an account the login may not authorize', async () => {
    const client = await ctx.registerClient('none')
    const { challenge } = pkcePair()
    const notGranted = await approve(client.client_id, challenge, outsiderEmail, accountB)
    const unknown = await approve(client.client_id, challenge, ctx.email, crypto.randomUUID())
    // A login that does hold a grant still cannot reach an account outside it.
    const outsider = await ownerPool.query<{ id: string }>(
      'SELECT id FROM users WHERE email = $1',
      [outsiderEmail],
    )
    const outside = await approve(client.client_id, challenge, ctx.email, outsider.rows[0]?.id)
    expect(outside.status).toBe(403)

    expect(notGranted.status).toBe(403)
    expect(unknown.status).toBe(403)
    expect(await notGranted.json()).toEqual({ error: 'access_denied' })
    expect(await unknown.json()).toEqual({ error: 'access_denied' })
    expect(await codeRows(client.client_id)).toBe(0)
    expect(refusalLine()).toEqual({
      client_id_prefix: `sha8:${contentDigest(client.client_id)}`,
      outcome: 'access_denied',
      reason: 'account_not_granted',
    })
  })

  it("ends the login's grant on the account when the deployment withdraws it (issue #568)", async () => {
    const client = await ctx.registerClient('none')
    const { verifier, challenge } = pkcePair()
    const res = await approve(client.client_id, challenge, ctx.email, accountB)
    const code = new URL(res.headers.get('location') as string).searchParams.get('code') as string
    const first = await ctx.tokenRequest({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT_URI,
      client_id: client.client_id,
    })
    expect(first.status).toBe(200)

    // Ids are matched whatever their case; a second call finds nothing left.
    expect(await revokeActorGrant(accountB.toUpperCase(), loginA.toUpperCase())).toBe(true)
    expect(await revokeActorGrant(accountB, loginA)).toBe(false)

    const refreshed = await ctx.tokenRequest({
      grant_type: 'refresh_token',
      refresh_token: first.json.refresh_token as string,
      client_id: client.client_id,
    })
    expect(refreshed.status).toBe(400)
    expect(refreshed.json.error).toBe('invalid_grant')
    await expect(ctx.connectMcp(first.json.access_token as string)).rejects.toThrow()
  })

  it('mints nothing for a consent the deployment withdrew while it was in flight (#568)', async () => {
    const client = await ctx.registerClient('none')
    // The hook answers "granted"; the withdrawal and its revoke land before the mint.
    duringResolve = async () => {
      duringResolve = async () => undefined
      granted.splice(granted.indexOf(accountB), 1)
      await revokeActorGrant(accountB, loginA)
    }
    try {
      const res = await approve(client.client_id, pkcePair().challenge, ctx.email, accountB)
      expect(res.status).toBe(403)
      expect(await res.json()).toEqual({ error: 'access_denied' })
      expect(await codeRows(client.client_id)).toBe(0)
      expect(refusalLine().reason).toBe('account_withdrawn')
    } finally {
      duringResolve = async () => undefined
      if (!granted.includes(accountB)) granted.push(accountB)
    }
  })

  it('deletes only the new code when the second hook answer is no (#568)', async () => {
    const connected = await ctx.registerClient('none')
    const { verifier, challenge } = pkcePair()
    const first = await approve(connected.client_id, challenge, ctx.email, accountB)
    const code = new URL(first.headers.get('location') as string).searchParams.get('code')
    const live = await ctx.tokenRequest({
      grant_type: 'authorization_code',
      code: code as string,
      code_verifier: verifier,
      redirect_uri: REDIRECT_URI,
      client_id: connected.client_id,
    })
    expect(live.status).toBe(200)

    // The hook drops the account between its two answers and nobody calls
    // revokeActorGrant: a hook that wrongly answers no looks the same.
    const client = await ctx.registerClient('none')
    duringResolve = async () => {
      duringResolve = async () => undefined
      granted.splice(granted.indexOf(accountB), 1)
    }
    try {
      const res = await approve(client.client_id, pkcePair().challenge, ctx.email, accountB)
      expect(res.status).toBe(403)
      expect(await codeRows(client.client_id)).toBe(0)
      expect(refusalLine().reason).toBe('account_withdrawn')
    } finally {
      duringResolve = async () => undefined
      if (!granted.includes(accountB)) granted.push(accountB)
    }
    // The grant the login already held on the account is not the consent's to end.
    const refreshed = await ctx.tokenRequest({
      grant_type: 'refresh_token',
      refresh_token: live.json.refresh_token as string,
      client_id: connected.client_id,
    })
    expect(refreshed.status).toBe(200)
  })

  // The engine's own check on the target (#568): the hook still returns the
  // account, and the mint refuses it because it is not live.
  it.each([
    ['deleted', (id: string) => ownerPool.query('DELETE FROM users WHERE id = $1', [id])],
    ['erased', (id: string) => deleteAccount(id, { now: new Date() })],
  ])('mints nothing for a granted account that was %s', async (_how, remove) => {
    const gone = (await createUser(`act-as-gone-${crypto.randomUUID()}@test.local`, PASSWORD)).id
    granted.push(gone)
    await remove(gone)
    const client = await ctx.registerClient('none')
    const res = await approve(client.client_id, pkcePair().challenge, ctx.email, gone)
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'access_denied' })
    expect(await codeRows(client.client_id)).toBe(0)
    expect(refusalLine()).toEqual({
      client_id_prefix: `sha8:${contentDigest(client.client_id)}`,
      outcome: 'access_denied',
      reason: 'account_deleted',
    })
  })

  it('mints nothing when the password changes after it was checked (issue #567)', async () => {
    const client = await ctx.registerClient('none')
    const before = await ownerPool.query<{ password_hash: string }>(
      'SELECT password_hash FROM users WHERE id = $1',
      [loginA],
    )
    // A reset or change commits between the credential check and the mint.
    duringResolve = () =>
      ownerPool.query("UPDATE users SET password_hash = 'moved' WHERE id = $1", [loginA])
    const { challenge } = pkcePair()
    let changed: Response
    try {
      changed = await approve(client.client_id, challenge, ctx.email, accountB)
      expect(changed.status).toBe(401)
      expect(await codeRows(client.client_id)).toBe(0)
    } finally {
      duringResolve = async () => undefined
      await ownerPool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [
        before.rows[0]?.password_hash,
        loginA,
      ])
    }
    // Issue #574: the answer is the wrong-password one, byte for byte apart
    // from the per-request CSRF value, so it reveals nothing about the change.
    const page = await ctx.getConsentPage({
      client_id: client.client_id,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
    })
    const wrong = await ctx.submitConsent(
      { ...page.hiddenFields, email: ctx.email, password: 'wrong-password', account: accountB },
      page.csrfCookie as string,
    )
    expect(wrong.status).toBe(401)
    const stripCsrf = (html: string) => html.replace(/name="csrf_token" value="[^"]*"/, '')
    const changedHtml = stripCsrf(await changed.text())
    expect(changedHtml).toContain('Invalid email or password.')
    expect(changedHtml).toBe(stripCsrf(await wrong.text()))
    expect(changed.headers.get('content-type')).toBe(wrong.headers.get('content-type'))
  })

  it('checks the credentials before the account, so a wrong password learns nothing', async () => {
    const client = await ctx.registerClient('none')
    const { challenge } = pkcePair()
    const page = await ctx.getConsentPage({
      client_id: client.client_id,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
    })
    const res = await ctx.submitConsent(
      { ...page.hiddenFields, email: ctx.email, password: 'wrong-password', account: accountB },
      page.csrfCookie as string,
    )
    expect(res.status).toBe(401)
    expect(await codeRows(client.client_id)).toBe(0)

    // The re-rendered form keeps the account, so the corrected retry is still
    // for B and never falls back to the login's own account.
    const html = await res.text()
    const retryFields = Object.fromEntries(
      [...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((m) => [
        m[1],
        m[2],
      ]),
    )
    expect(retryFields.account).toBe(accountB)
    const cookie = /oauth_csrf=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')?.[1] as string
    const retry = await ctx.submitConsent(
      { ...retryFields, email: ctx.email, password: PASSWORD },
      cookie,
    )
    expect(retry.status).toBe(302)
    const codes = await ownerPool.query<{ user_id: string; actor_user_id: string | null }>(
      'SELECT user_id, actor_user_id FROM oauth_codes WHERE client_id = $1',
      [client.client_id],
    )
    expect(codes.rows).toEqual([{ user_id: accountB, actor_user_id: loginA }])
  })
})
