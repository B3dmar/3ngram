// SPDX-License-Identifier: Apache-2.0
// POST /auth/change-password with `revokeOauthGrants` (issue #571), end to end
// against the in-process app and the real runtime role. A routine password
// change leaves a connected app working; with the flag the same request also
// ends the login's OAuth grants: the access token stops resolving and the
// refresh token is refused, while the session that asked stays valid.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  type OAuthConformanceContext,
  PASSWORD,
  setupConformance,
  type TokenSet,
} from './oauth-conformance.helpers.js'

let ctx: OAuthConformanceContext
let teardown: () => Promise<void>
let session: string
let tokens: TokenSet & { client: { client_id: string; client_secret?: string } }
/** The account's password as the tests leave it, one change at a time. */
let current = PASSWORD

async function changePassword(body: Record<string, unknown>): Promise<number> {
  const res = await fetch(`${ctx.baseUrl}/auth/change-password`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${session}` },
    body: JSON.stringify(body),
  })
  return res.status
}

const refresh = () =>
  ctx.tokenRequest({
    grant_type: 'refresh_token',
    refresh_token: tokens.refresh_token,
    client_id: tokens.client.client_id,
    client_secret: tokens.client.client_secret as string,
  })

const sessionStatus = async () =>
  (await fetch(`${ctx.baseUrl}/auth/api-keys`, { headers: { authorization: `Bearer ${session}` } }))
    .status

beforeAll(async () => {
  ;({ ctx, teardown } = await setupConformance())
  const signedIn = await fetch(`${ctx.baseUrl}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: ctx.email, password: PASSWORD }),
  })
  expect(signedIn.status).toBe(200)
  session = ((await signedIn.json()) as { token: string }).token
  tokens = await ctx.fullFlow()
  expect(await ctx.mcpStatus(tokens.access_token)).toBe(200)
})

afterAll(async () => {
  await teardown()
})

describe('POST /auth/change-password and connected apps (issue #571)', () => {
  it('leaves a connected app working when the flag is absent or false', async () => {
    for (const flag of [{}, { revokeOauthGrants: false }]) {
      const next = `changed-without-revoke-${crypto.randomUUID()}`
      expect(await changePassword({ currentPassword: current, newPassword: next, ...flag })).toBe(
        204,
      )
      current = next
      expect(await ctx.mcpStatus(tokens.access_token)).toBe(200)
    }
  })

  it('400 for a flag that is not a boolean, and nothing changes', async () => {
    const status = await changePassword({
      currentPassword: current,
      newPassword: `never-set-${crypto.randomUUID()}`,
      revokeOauthGrants: 'yes',
    })
    expect(status).toBe(400)
    expect(await ctx.mcpStatus(tokens.access_token)).toBe(200)
  })

  it('403 for a wrong current password revokes nothing, flag or not', async () => {
    const status = await changePassword({
      currentPassword: 'definitely-not-it',
      newPassword: `never-set-${crypto.randomUUID()}`,
      revokeOauthGrants: true,
    })
    expect(status).toBe(403)
    expect(await ctx.mcpStatus(tokens.access_token)).toBe(200)
  })

  it('with the flag ends the grant: access refused, refresh refused, session kept', async () => {
    const next = `changed-with-revoke-${crypto.randomUUID()}`
    expect(
      await changePassword({
        currentPassword: current,
        newPassword: next,
        revokeOauthGrants: true,
      }),
    ).toBe(204)
    current = next

    expect(await ctx.mcpStatus(tokens.access_token)).toBe(401)
    const refreshed = await refresh()
    expect(refreshed.status).toBe(400)
    expect(refreshed.json.error).toBe('invalid_grant')
    // The session that made the request is the one a password change keeps.
    expect(await sessionStatus()).toBe(200)
  })
})
