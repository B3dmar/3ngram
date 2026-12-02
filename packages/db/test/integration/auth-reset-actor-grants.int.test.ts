// SPDX-License-Identifier: Apache-2.0
// A password reset ends what the login authorized for OTHER accounts (issue
// #567): the live tokens and pending codes naming it as actor, with its own.
// Reset is the recovery path after a stolen password, so a connector the thief
// authorized for another account must not keep a refreshable grant.
// Runtime role (app_user, NOBYPASSRLS): the reset resolver is SECURITY DEFINER,
// and the cross-account predicates are its sole boundary.
import { createHash, randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { registerClient } from '../../src/auth-oauth-clients.js'
import { consumeOauthCode, insertOauthCode } from '../../src/auth-oauth-codes.js'
import { insertOauthTokenPair } from '../../src/auth-oauth-tokens.js'
import { insertPasswordResetToken, resetPasswordAtomic } from '../../src/auth-reset-tokens.js'
import { closeDb } from '../../src/client.js'
import { assertPending, holdOpen, releaseHeld, track } from './concurrency.js'
import { closePools, ownerPool, seedUser } from './helpers.js'

let actor: string
let other: string
let tenant: string
let client: string

const hour = () => new Date(Date.now() + 3_600_000)
const token = (kind: 'access' | 'refresh') => ({
  tokenHash: `${kind}-${randomUUID()}`,
  kind,
  clientId: client,
  scope: 'memory:read',
  expiresAt: hour(),
})

/** A pending code for `userId`, minted by `by` when that is another login. */
async function code(userId: string, by?: string): Promise<string> {
  const codeHash = `code-${randomUUID()}`
  await insertOauthCode(userId, {
    codeHash,
    clientId: client,
    redirectUri: 'https://reset.example.com/callback',
    redirectUriSupplied: true,
    codeChallenge: 'challenge',
    scope: 'memory:read',
    expiresAt: hour(),
    ...(by === undefined ? {} : { actorUserId: by }),
  })
  return codeHash
}

/** Consume a code and exchange it for a pair on `userId`. */
async function grant(userId: string, by?: string) {
  const codeHash = await code(userId, by)
  await consumeOauthCode(codeHash)
  return insertOauthTokenPair(userId, token('access'), token('refresh'), undefined, codeHash)
}

async function reset(userId: string): Promise<string | undefined> {
  const hash = createHash('sha256').update(randomUUID()).digest('hex')
  await insertPasswordResetToken(userId, { tokenHash: hash, expiresAt: hour() })
  return resetPasswordAtomic(hash, `new-hash-${randomUUID()}`)
}

/** Live token rows on `userId`, as the actor each names. */
async function liveActors(userId: string): Promise<Array<string | null>> {
  const rows = await ownerPool.query<{ actor_user_id: string | null }>(
    `SELECT actor_user_id FROM oauth_tokens
     WHERE user_id = $1 AND client_id = $2 AND revoked_at IS NULL ORDER BY actor_user_id`,
    [userId, client],
  )
  return rows.rows.map((r) => r.actor_user_id)
}

beforeAll(async () => {
  actor = await seedUser(`reset-actor-${randomUUID()}@test.local`)
  other = await seedUser(`reset-other-${randomUUID()}@test.local`)
  tenant = await seedUser(`reset-tenant-${randomUUID()}@test.local`)
  client = randomUUID()
  await registerClient({
    clientId: client,
    clientName: 'reset-actor-client',
    redirectUris: ['https://reset.example.com/callback'],
    tokenEndpointAuthMethod: 'none',
    clientSecretHash: null,
  })
})

afterEach(async () => {
  await releaseHeld()
  await ownerPool.query('DELETE FROM oauth_codes WHERE client_id = $1', [client])
  await ownerPool.query('DELETE FROM oauth_tokens WHERE client_id = $1', [client])
})

afterAll(async () => {
  await ownerPool.query('DELETE FROM oauth_clients WHERE client_id = $1', [client])
  await ownerPool.query('DELETE FROM users WHERE id = ANY($1)', [[actor, other, tenant]])
  await closeDb()
  await closePools()
})

describe('password reset and grants made for other accounts (issue #567)', () => {
  it('revokes the tokens the login authorized elsewhere, and only those', async () => {
    expect(await grant(tenant, actor)).toEqual({ actorUserId: actor })
    expect(await grant(tenant, other)).toEqual({ actorUserId: other })
    expect(await grant(tenant)).toEqual({ actorUserId: null })
    expect(await grant(actor)).toEqual({ actorUserId: null })

    expect(await reset(actor)).toBe(actor)

    // The tenant keeps its own grant and the one another login authorized.
    expect(await liveActors(tenant)).toEqual([other, other, null, null])
    expect(await liveActors(actor)).toEqual([])
  })

  it("leaves the login's grants on other accounts alone when the tenant resets", async () => {
    await grant(tenant, actor)
    await grant(actor)
    expect(await reset(tenant)).toBe(tenant)
    // The tenant's reset revokes everything on the tenant, whoever authorized it,
    // and nothing on the login's own account.
    expect(await liveActors(tenant)).toEqual([])
    expect(await liveActors(actor)).toEqual([null, null])
  })

  it('deletes pending codes the login holds or minted, so none mints after the reset', async () => {
    const minted = await code(tenant, actor)
    const own = await code(actor)
    const untouched = await code(tenant, other)
    // An attacker already consumed one code and has not exchanged it yet.
    const consumed = await code(tenant, actor)
    await consumeOauthCode(consumed)

    await reset(actor)

    expect(await consumeOauthCode(minted)).toBeUndefined()
    expect(await consumeOauthCode(own)).toBeUndefined()
    expect(
      await insertOauthTokenPair(tenant, token('access'), token('refresh'), undefined, consumed),
    ).toBeUndefined()
    expect(await liveActors(tenant)).toEqual([])
    expect((await consumeOauthCode(untouched))?.userId).toBe(tenant)
  })

  it('orders an exchange behind a reset that has already written the actor row', async () => {
    const pending = await code(tenant, actor)
    await consumeOauthCode(pending)
    // The reset's first write is the login's users row; hold that write open.
    const resetting = holdOpen(actor, (tx) =>
      tx.execute(sql`UPDATE users SET password_hash = password_hash WHERE id = ${actor}`),
    )
    await resetting.ready
    const exchanging = track(
      insertOauthTokenPair(tenant, token('access'), token('refresh'), undefined, pending),
    )
    await assertPending(exchanging, 'exchange waits for the reset to finish')
    // The rest of the reset: the code is gone by the time it commits.
    await ownerPool.query('DELETE FROM oauth_codes WHERE code_hash = $1', [pending])
    await resetting.commit()
    expect(await exchanging).toBeUndefined()
    expect(await liveActors(tenant)).toEqual([])
  })

  it('orders a reset of the account itself behind an exchange in flight', async () => {
    const pending = await code(actor)
    await consumeOauthCode(pending)
    const resetting = holdOpen(actor, (tx) =>
      tx.execute(sql`UPDATE users SET password_hash = password_hash WHERE id = ${actor}`),
    )
    await resetting.ready
    const exchanging = track(
      insertOauthTokenPair(actor, token('access'), token('refresh'), undefined, pending),
    )
    await assertPending(exchanging, 'own exchange waits for the reset to finish')
    await ownerPool.query('DELETE FROM oauth_codes WHERE code_hash = $1', [pending])
    await resetting.commit()
    expect(await exchanging).toBeUndefined()
  })
})
