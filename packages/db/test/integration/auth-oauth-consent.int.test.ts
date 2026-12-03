// SPDX-License-Identifier: Apache-2.0
// Grant-scoped consent wrappers against the REAL runtime role (app_user,
// NOBYPASSRLS) — owner bypasses RLS and would prove nothing (docs/concepts/testing.mdx).
// Covers the withTenant() JOIN that derives "apps I authorized" from the
// CALLER'S oauth_tokens, and that a per-user revoke kills only the caller's
// tokens for the client while another user's grant for the SAME client survives
// (A3 acceptance criterion). Clients are GLOBAL (no user_id);
// listClientsAuthorizedByUser must therefore surface a client ONLY because the
// caller holds a live token for it.
import { createHash, randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { eraseAccountData } from '../../src/account-delete.js'
import {
  listClientsAuthorizedByUser,
  registerClient,
  revokeActorGrantsOnAccount,
  revokeClientForUser,
} from '../../src/auth-oauth-clients.js'
import { consumeOauthCode, deleteOauthCode, insertOauthCode } from '../../src/auth-oauth-codes.js'
import {
  insertOauthTokenPair,
  type NewOauthToken,
  rotateOauthRefreshToken,
} from '../../src/auth-oauth-tokens.js'
import { insertPasswordResetToken, resetPasswordAtomic } from '../../src/auth-reset-tokens.js'
import { closeDb, withTenant } from '../../src/client.js'
import {
  assertPending,
  holdOpen,
  ROW_LOCK,
  releaseHeld,
  track,
  waitForLockWait,
} from './concurrency.js'
import { closePools, ownerPool, seedUser } from './helpers.js'

let userA: string
let userB: string
let sharedClientId: string
let aOnlyClientId: string
/** Per-test clients seeded inside it() bodies, cleaned up in afterAll. */
const extraClientIds: string[] = []

const hour = () => new Date(Date.now() + 3_600_000)
const hourAgo = () => new Date(Date.now() - 3_600_000)

/** Seed a global DCR client (public, no secret) and return its client_id. */
async function seedClient(name: string): Promise<string> {
  const clientId = randomUUID()
  await registerClient({
    clientId,
    clientName: name,
    redirectUris: [`https://${name}.example.com/callback`],
    tokenEndpointAuthMethod: 'none',
    clientSecretHash: null,
  })
  return clientId
}

/** Issue a live access+refresh grant for (userId, clientId). */
async function grant(userId: string, clientId: string): Promise<void> {
  await insertOauthTokenPair(
    userId,
    {
      tokenHash: `access-${randomUUID()}`,
      kind: 'access',
      clientId,
      scope: 'memory:read',
      expiresAt: hour(),
    },
    {
      tokenHash: `refresh-${randomUUID()}`,
      kind: 'refresh',
      clientId,
      scope: 'memory:read',
      expiresAt: hour(),
    },
  )
}

/** Issue an EXPIRED access+refresh grant for (userId, clientId). */
async function expiredGrant(userId: string, clientId: string): Promise<void> {
  await insertOauthTokenPair(
    userId,
    {
      tokenHash: `access-${randomUUID()}`,
      kind: 'access',
      clientId,
      scope: 'memory:read',
      expiresAt: hourAgo(),
    },
    {
      tokenHash: `refresh-${randomUUID()}`,
      kind: 'refresh',
      clientId,
      scope: 'memory:read',
      expiresAt: hourAgo(),
    },
  )
}

/** Seed a live, unused PKCE code for (userId, clientId); returns its raw hash. */
async function seedCode(userId: string, clientId: string, actorUserId?: string): Promise<string> {
  const codeHash = `code-${randomUUID()}`
  await insertOauthCode(userId, {
    codeHash,
    clientId,
    redirectUri: 'https://app.example.com/callback',
    redirectUriSupplied: true,
    codeChallenge: 'challenge',
    scope: 'memory:read',
    expiresAt: hour(),
    ...(actorUserId === undefined ? {} : { actorUserId }),
  })
  return codeHash
}

beforeAll(async () => {
  userA = await seedUser('oauth-consent-a@test.local')
  userB = await seedUser('oauth-consent-b@test.local')
  sharedClientId = await seedClient('shared-client')
  aOnlyClientId = await seedClient('a-only-client')
  // A authorized both clients; B authorized only the shared one.
  await grant(userA, sharedClientId)
  await grant(userA, aOnlyClientId)
  await grant(userB, sharedClientId)
})

afterAll(async () => {
  // Drop the users' codes/tokens first; oauth_clients CASCADE covers the rest,
  // but the per-test clients are tracked in `extraClientIds` so they go too.
  await ownerPool.query('DELETE FROM oauth_codes WHERE user_id = ANY($1)', [[userA, userB]])
  await ownerPool.query('DELETE FROM oauth_tokens WHERE user_id = ANY($1)', [[userA, userB]])
  await ownerPool.query('DELETE FROM oauth_clients WHERE client_id = ANY($1)', [
    [sharedClientId, aOnlyClientId, ...extraClientIds],
  ])
  await closeDb()
  await closePools()
})

describe('auth-oauth consent (runtime role, real withTenant + RLS)', () => {
  it('lists ONLY the clients the caller authorized (grant-scoped, RLS)', async () => {
    const aClients = await listClientsAuthorizedByUser(userA)
    const aIds = aClients.map((c) => c.clientId)
    expect(aIds).toContain(sharedClientId)
    expect(aIds).toContain(aOnlyClientId)

    // B authorized only the shared client — A's exclusive client must be invisible to B.
    const bClients = await listClientsAuthorizedByUser(userB)
    const bIds = bClients.map((c) => c.clientId)
    expect(bIds).toContain(sharedClientId)
    expect(bIds).not.toContain(aOnlyClientId)
  })

  it('surfaces client metadata (name + redirect uris) but never a secret hash', async () => {
    const aClients = await listClientsAuthorizedByUser(userA)
    const shared = aClients.find((c) => c.clientId === sharedClientId)
    expect(shared?.clientName).toBe('shared-client')
    expect(shared?.redirectUris).toEqual(['https://shared-client.example.com/callback'])
    expect(shared?.authorizedAt).toBeInstanceOf(Date)
    expect(JSON.stringify(aClients)).not.toContain('clientSecretHash')
  })

  it("revoke kills the caller's tokens for the client but leaves another user's grant intact", async () => {
    // A revokes the shared client: A's grant goes away, B's grant for the SAME
    // client must survive (the global client row is never touched).
    const revoked = await revokeClientForUser(userA, sharedClientId)
    expect(revoked).toBeGreaterThan(0)

    const aClients = await listClientsAuthorizedByUser(userA)
    expect(aClients.map((c) => c.clientId)).not.toContain(sharedClientId)
    // A still holds the exclusive client — only the shared grant was revoked.
    expect(aClients.map((c) => c.clientId)).toContain(aOnlyClientId)

    // B's grant for the shared client is untouched.
    const bClients = await listClientsAuthorizedByUser(userB)
    expect(bClients.map((c) => c.clientId)).toContain(sharedClientId)
  })

  it('a second revoke of an already-revoked grant matches nothing (idempotent)', async () => {
    // userA already revoked sharedClientId above; a repeat closes no live token.
    expect(await revokeClientForUser(userA, sharedClientId)).toBe(0)
  })

  it('isolates tenants: B cannot revoke A-only grant (RLS makes the rows invisible)', async () => {
    expect(await revokeClientForUser(userB, aOnlyClientId)).toBe(0)
    // A's grant for its exclusive client still stands.
    const aClients = await listClientsAuthorizedByUser(userA)
    expect(aClients.map((c) => c.clientId)).toContain(aOnlyClientId)
  })

  // BUG 1: a client whose tokens have all naturally expired is dead and
  // must NOT surface as a live Connected app; one with ≥1 live token must.
  it('excludes clients whose tokens have all expired, includes ones with a live token', async () => {
    const expiredOnly = await seedClient('expired-only-client')
    const liveClient = await seedClient('live-client')
    extraClientIds.push(expiredOnly, liveClient)
    await expiredGrant(userA, expiredOnly)
    await grant(userA, liveClient)

    const ids = (await listClientsAuthorizedByUser(userA)).map((c) => c.clientId)
    expect(ids).not.toContain(expiredOnly)
    expect(ids).toContain(liveClient)
  })

  // BUG 2: revoke must also burn the caller's LIVE unused codes for the
  // client, so a pending /authorize code cannot be exchanged post-revoke —
  // while another user's code for the SAME client stays exchangeable.
  it('burns the caller live code on revoke but leaves another user code exchangeable', async () => {
    const client = await seedClient('code-burn-client')
    extraClientIds.push(client)
    await grant(userA, client)
    const aCode = await seedCode(userA, client)
    const bCode = await seedCode(userB, client)

    await revokeClientForUser(userA, client)

    // A's pending code is burned: the consume resolver finds no live winner.
    expect(await consumeOauthCode(aCode)).toBeUndefined()
    // B's code for the SAME client is untouched and still exchangeable.
    const bGrant = await consumeOauthCode(bCode)
    expect(bGrant?.userId).toBe(userB)
    expect(bGrant?.clientId).toBe(client)
  })
})

// Issue #573: a disconnect also ends a grant that is between its code's
// consume and its pair insert. The codes are deleted, and the pair insert
// refuses when its code row is gone.
describe('a disconnect against a code exchange in flight (issue #573)', () => {
  afterEach(releaseHeld)
  const pair = (clientId: string) =>
    (['access', 'refresh'] as const).map((kind) => ({
      tokenHash: `${kind}-${randomUUID()}`,
      kind,
      clientId,
      scope: 'memory:read',
      expiresAt: hour(),
    })) as [NewOauthToken, NewOauthToken]
  const exchange = (userId: string, clientId: string, codeHash: string) => {
    const [access, refresh] = pair(clientId)
    return insertOauthTokenPair(userId, access, refresh, undefined, codeHash)
  }
  const liveTokens = async (userId: string, clientId: string) =>
    (
      await ownerPool.query(
        'SELECT 1 FROM oauth_tokens WHERE user_id = $1 AND client_id = $2 AND revoked_at IS NULL',
        [userId, clientId],
      )
    ).rowCount
  const codeOwners = async (clientId: string) =>
    (
      await ownerPool.query<{ user_id: string }>(
        'SELECT user_id FROM oauth_codes WHERE client_id = $1 ORDER BY user_id',
        [clientId],
      )
    ).rows.map((r) => r.user_id)

  it('refuses the pair of a code consumed just before the disconnect', async () => {
    const client = await seedClient('disconnect-consumed-client')
    extraClientIds.push(client)
    const code = await seedCode(userA, client)
    expect((await consumeOauthCode(code))?.userId).toBe(userA)

    // No live token yet, so nothing to count; the consumed code still goes.
    expect(await revokeClientForUser(userA, client)).toBe(0)

    expect(await exchange(userA, client, code)).toBeUndefined()
    expect(await liveTokens(userA, client)).toBe(0)
  })

  it("deletes the account's codes for the client, used or not, and no one else's", async () => {
    const client = await seedClient('disconnect-codes-client')
    const otherClient = await seedClient('disconnect-other-client')
    extraClientIds.push(client, otherClient)
    const used = await seedCode(userA, client)
    await consumeOauthCode(used)
    await seedCode(userA, client)
    // A code another login minted for A's account is A's row.
    await seedCode(userA, client, userB)
    // Not A's: B's own code, and one A minted for B's account.
    await seedCode(userB, client)
    await seedCode(userB, client, userA)
    // A's code for another client.
    const kept = await seedCode(userA, otherClient)

    await revokeClientForUser(userA, client)

    expect(await codeOwners(client)).toEqual([userB, userB])
    expect((await consumeOauthCode(kept))?.clientId).toBe(otherClient)
  })

  it('waits for an exchange in flight, then revokes the pair it committed', async () => {
    const client = await seedClient('disconnect-wait-client')
    extraClientIds.push(client)
    const code = await seedCode(userA, client)
    await consumeOauthCode(code)
    // Park the exchange at its read of the users row: by then it holds the
    // account-lifecycle lock. FOR UPDATE stands in for nothing in production;
    // it only stops the exchange's FOR SHARE.
    const holder = holdOpen(userB, (tx) =>
      tx.execute(sql`SELECT 1 FROM users WHERE id = ${userA} FOR UPDATE`),
    )
    await holder.ready
    const exchanging = track(exchange(userA, client, code))
    const [exchangePid] = await waitForLockWait({ locktype: ROW_LOCK, blockedBy: holder.pid })
    if (exchangePid === undefined) throw new Error('exchange did not park on the users row')

    const disconnecting = track(revokeClientForUser(userA, client))
    await waitForLockWait({ locktype: 'advisory', blockedBy: exchangePid })
    await assertPending(disconnecting, 'disconnect waits for the exchange to commit')

    await holder.commit()
    // The exchange was first: it gets its pair, and the disconnect revokes it.
    expect(await exchanging).toEqual({ actorUserId: null })
    expect(await disconnecting).toBe(2)
    expect(await liveTokens(userA, client)).toBe(0)
    expect(await codeOwners(client)).toEqual([])
  })

  it('makes an exchange wait for a disconnect in flight, then refuses its pair', async () => {
    const client = await seedClient('disconnect-first-client')
    extraClientIds.push(client)
    await grant(userA, client)
    const code = await seedCode(userA, client)
    await consumeOauthCode(code)
    // Park the disconnect on a live token row: it holds the lifecycle lock.
    const holder = holdOpen(userA, (tx) =>
      tx.execute(
        sql`SELECT 1 FROM oauth_tokens WHERE user_id = ${userA} AND client_id = ${client} FOR UPDATE`,
      ),
    )
    await holder.ready
    const disconnecting = track(revokeClientForUser(userA, client))
    const [disconnectPid] = await waitForLockWait({ locktype: ROW_LOCK, blockedBy: holder.pid })
    if (disconnectPid === undefined) throw new Error('disconnect did not park on the token row')

    const exchanging = track(exchange(userA, client, code))
    await waitForLockWait({ locktype: 'advisory', blockedBy: disconnectPid })
    await assertPending(exchanging, 'exchange waits for the disconnect to commit')

    await holder.commit()
    expect(await disconnecting).toBe(2)
    // The disconnect deleted the consumed code, so there is no pair.
    expect(await exchanging).toBeUndefined()
    expect(await liveTokens(userA, client)).toBe(0)
  })
})

describe('the acting login travels with the grant (issue #506)', () => {
  afterEach(releaseHeld)
  const token = (kind: 'access' | 'refresh', clientId: string) => ({
    tokenHash: `${kind}-${randomUUID()}`,
    kind,
    clientId,
    scope: 'memory:read',
    expiresAt: hour(),
  })
  const familyActors = async (tenant: string, clientId: string, live = false) =>
    (
      await ownerPool.query(
        `SELECT actor_user_id FROM oauth_tokens WHERE user_id = $1 AND client_id = $2
           AND (NOT $3 OR revoked_at IS NULL)`,
        [tenant, clientId, live],
      )
    ).rows.map((r) => r.actor_user_id)
  /** Login `actor` authorized a code for account B; returns its consumed hash. */
  const actedCode = async (name: string, actor: string) => {
    const client = await seedClient(name)
    extraClientIds.push(client)
    const code = await seedCode(userB, client, actor)
    expect((await consumeOauthCode(code))?.userId).toBe(userB)
    return { client, code }
  }
  const exchange = (client: string, code: string) =>
    insertOauthTokenPair(userB, token('access', client), token('refresh', client), undefined, code)

  it('copies the actor from the code to the pair and through refresh rotation', async () => {
    const { client, code } = await actedCode('actor-client', userA)
    // Another tenant cannot see B's code at all, so it cannot exchange it.
    expect(
      await insertOauthTokenPair(userA, token('access', client), undefined, undefined, code),
    ).toBeUndefined()
    const refresh = token('refresh', client)
    expect(
      await insertOauthTokenPair(userB, token('access', client), refresh, undefined, code),
    ).toEqual({ actorUserId: userA })
    // The successor pair inherits the actor.
    expect(
      await rotateOauthRefreshToken(
        userB,
        refresh.tokenHash,
        token('access', client),
        token('refresh', client),
      ),
    ).toEqual({ actorUserId: userA })

    const actors = await familyActors(userB, client)
    expect(actors).toHaveLength(4)
    expect(new Set(actors)).toEqual(new Set([userA]))
  })

  it('leaves a login authorizing itself with no actor', async () => {
    const client = await seedClient('self-client')
    extraClientIds.push(client)
    const code = await seedCode(userA, client)
    await consumeOauthCode(code)
    expect(
      await insertOauthTokenPair(userA, token('access', client), undefined, undefined, code),
    ).toEqual({ actorUserId: null })
    expect(new Set(await familyActors(userA, client))).toEqual(new Set([null]))
  })

  it('refuses an actor that is not an existing login', async () => {
    const client = await seedClient('ghost-actor-client')
    extraClientIds.push(client)
    await expect(seedCode(userB, client, randomUUID())).rejects.toSatisfy((e: Error) =>
      /foreign key/.test(String((e as { cause?: unknown }).cause ?? e)),
    )
  })

  it('refuses the pair when the actor is hard-deleted mid-exchange (#531)', async () => {
    const actor = await seedUser(`oauth-actor-${randomUUID()}@test.local`)
    const { client, code } = await actedCode('vanishing-actor-client', actor)
    const deleter = await ownerPool.connect()
    try {
      await deleter.query('BEGIN')
      await deleter.query('DELETE FROM users WHERE id = $1', [actor])
      const pid = (await deleter.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
      const issued = track(exchange(client, code))
      await waitForLockWait({ locktype: ROW_LOCK, blockedBy: pid })
      await assertPending(issued, 'exchange behind the delete')
      await deleter.query('COMMIT')
      // invalid_grant, not a foreign-key error, and no token rows.
      expect(await issued).toBeUndefined()
    } finally {
      await deleter.query('ROLLBACK').catch(() => undefined)
      deleter.release()
    }
    expect(await familyActors(userB, client)).toEqual([])
  })

  it('refuses the pair when the actor is erased mid-exchange', async () => {
    const actor = await seedUser(`oauth-actor-${randomUUID()}@test.local`)
    const { client, code } = await actedCode('erased-actor-client', actor)
    const erasure = holdOpen(actor, (tx) => eraseAccountData(tx, actor, new Date()))
    await erasure.ready
    const issued = track(exchange(client, code))
    await waitForLockWait({ locktype: ROW_LOCK, blockedBy: erasure.pid })
    await assertPending(issued, 'exchange behind the erasure')
    await erasure.commit()
    expect(await issued).toBeUndefined()
    expect(await familyActors(userB, client)).toEqual([])
  })

  it('refuses a refresh when the actor is erased mid-rotation', async () => {
    const actor = await seedUser(`oauth-actor-${randomUUID()}@test.local`)
    const { client, code } = await actedCode('erased-refresh-client', actor)
    const refresh = token('refresh', client)
    await insertOauthTokenPair(userB, token('access', client), refresh, undefined, code)
    const erasure = holdOpen(actor, (tx) => eraseAccountData(tx, actor, new Date()))
    await erasure.ready
    const rotated = track(
      rotateOauthRefreshToken(
        userB,
        refresh.tokenHash,
        token('access', client),
        token('refresh', client),
      ),
    )
    await waitForLockWait({ locktype: ROW_LOCK, blockedBy: erasure.pid })
    await assertPending(rotated, 'refresh behind the erasure')
    await erasure.commit()
    expect(await rotated).toBeUndefined()
    expect(await familyActors(userB, client, true)).toEqual([])
  })

  it('erasing the actor revokes its grants on other accounts, and only those', async () => {
    const actor = await seedUser(`oauth-actor-${randomUUID()}@test.local`)
    const { client, code } = await actedCode('revoked-actor-client', actor)
    expect(await exchange(client, code)).toEqual({ actorUserId: actor })
    await grant(userB, client) // B's own grant on the same client
    const erased = await withTenant(actor, (tx) => eraseAccountData(tx, actor, new Date()))
    expect(erased?.oauthTokensRevoked).toBe(2)
    expect(await familyActors(userB, client, true)).toEqual([null, null])
  })

  it('erases two logins with reciprocal grants concurrently, without a deadlock', async () => {
    const x = await seedUser(`oauth-actor-${randomUUID()}@test.local`)
    const y = await seedUser(`oauth-actor-${randomUUID()}@test.local`)
    const client = await seedClient('reciprocal-client')
    extraClientIds.push(client)
    for (const [tenant, actor] of [
      [x, y],
      [y, x],
    ] as const) {
      const code = await seedCode(tenant, client, actor)
      await consumeOauthCode(code)
      const pair = [token('access', client), token('refresh', client)] as const
      expect(await insertOauthTokenPair(tenant, ...pair, undefined, code)).toBeDefined()
    }
    // Park y's erasure at its tombstone UPDATE behind a FOR SHARE holder, so
    // every statement before it has run and holds its row locks.
    const holder = holdOpen(y, (tx) =>
      tx.execute(sql`SELECT 1 FROM users WHERE id = ${y} FOR SHARE`),
    )
    await holder.ready
    const erasingY = track(withTenant(y, (tx) => eraseAccountData(tx, y, new Date())))
    await waitForLockWait({ locktype: ROW_LOCK, blockedBy: holder.pid })
    // x's erasure must not wait on y's: it would deadlock once y resumes.
    const erasedX = await withTenant(x, (tx) => eraseAccountData(tx, x, new Date()))
    expect(erasedX?.oauthTokensRevoked).toBe(4)
    await holder.commit()
    expect((await erasingY)?.alreadyErased).toBe(false)
    expect(await familyActors(x, client, true)).toEqual([])
    expect(await familyActors(y, client, true)).toEqual([])
  })

  it('erases an account while it disconnects a client, without a deadlock', async () => {
    const owner = await seedUser(`oauth-owner-${randomUUID()}@test.local`)
    const client = await seedClient('disconnect-client')
    extraClientIds.push(client)
    await grant(owner, client)
    await seedCode(owner, client) // a live, unused code
    // Park the erasure at its tombstone UPDATE: every statement before it has run.
    const holder = holdOpen(owner, (tx) =>
      tx.execute(sql`SELECT 1 FROM users WHERE id = ${owner} FOR SHARE`),
    )
    await holder.ready
    const erasing = track(withTenant(owner, (tx) => eraseAccountData(tx, owner, new Date())))
    const [erasurePid] = await waitForLockWait({ locktype: ROW_LOCK, blockedBy: holder.pid })
    if (erasurePid === undefined) throw new Error('erasure did not park on the users row')
    // Disconnect takes the account-lifecycle lock first (issue #573), which
    // the erasure holds: it queues behind the erasure before it touches a
    // token or a code, so the two cannot deadlock over those rows.
    const disconnecting = track(revokeClientForUser(owner, client))
    await waitForLockWait({ locktype: 'advisory', blockedBy: erasurePid })
    await assertPending(disconnecting, 'disconnect waits for the erasure to commit')
    await holder.commit()
    expect((await erasing)?.alreadyErased).toBe(false)
    // The erasure revoked the tokens and deleted the codes; nothing is left.
    expect(await disconnecting).toBe(0)
    expect(await familyActors(owner, client, true)).toEqual([])
    const codes = await ownerPool.query('SELECT 1 FROM oauth_codes WHERE user_id = $1', [owner])
    expect(codes.rowCount).toBe(0)
  })

  it('the revocation function refuses a live actor and another tenant', async () => {
    // Its own refusal, not a missing EXECUTE grant (same SQLSTATE).
    const refused = (e: Error) =>
      /not the erased actor/.test(String((e as { cause?: Error }).cause?.message))
    const revoke = (tenant: string, actor: string) =>
      withTenant(tenant, (tx) => tx.execute(sql`SELECT auth_revoke_actor_oauth_tokens(${actor})`))
    // userA is live; a tombstoned actor is only revocable from its own tenant.
    await expect(revoke(userA, userA)).rejects.toSatisfy(refused)
    const actor = await seedUser(`oauth-actor-${randomUUID()}@test.local`)
    await withTenant(actor, (tx) => eraseAccountData(tx, actor, new Date()))
    await expect(revoke(userB, actor)).rejects.toSatisfy(refused)
    expect(
      await withTenant(actor, (tx) =>
        tx.execute(sql`SELECT auth_revoke_actor_oauth_tokens(${actor}) AS n`),
      ),
    ).toMatchObject({ rows: [{ n: 0 }] })
  })

  it('queues concurrent erasures inside the id-ordered token acquisition without deadlocking (#551)', async () => {
    const x = await seedUser(`oauth-actor-${randomUUID()}@test.local`)
    const y = await seedUser(`oauth-actor-${randomUUID()}@test.local`)
    const client = await seedClient('ordered-erasure-client')
    extraClientIds.push(client)
    for (const [tenant, actor] of [
      [x, y],
      [y, x],
    ] as const) {
      const code = await seedCode(tenant, client, actor)
      await consumeOauthCode(code)
      const pair = [token('access', client), token('refresh', client)] as const
      expect(await insertOauthTokenPair(tenant, ...pair, undefined, code)).toBeDefined()
    }
    const highest = (
      await ownerPool.query<{ id: string; user_id: string }>(
        'SELECT id, user_id FROM oauth_tokens WHERE user_id = ANY($1) ORDER BY id DESC LIMIT 1',
        [[x, y]],
      )
    ).rows[0]
    expect(highest).toBeDefined()
    if (!highest) throw new Error('expected seeded oauth_tokens rows')
    // Hold the highest id so y locks the lower ids inside ORDER BY id FOR UPDATE
    // and parks before reaching the highest id.
    const holder = holdOpen(highest.user_id, (tx) =>
      tx.execute(sql`SELECT 1 FROM oauth_tokens WHERE id = ${highest.id} FOR UPDATE`),
    )
    await holder.ready
    const erasingY = track(withTenant(y, (tx) => eraseAccountData(tx, y, new Date())))
    const [yPid] = await waitForLockWait({ locktype: ROW_LOCK, blockedBy: holder.pid })
    expect(yPid).toBeDefined()
    // x must lock the lowest shared id first and queue behind y instead of
    // locking the highest id or jumping ahead.
    const erasingX = track(withTenant(x, (tx) => eraseAccountData(tx, x, new Date())))
    await waitForLockWait({ locktype: ROW_LOCK, blockedBy: yPid })
    await assertPending(erasingY, 'y waiting on highest token id')
    await assertPending(erasingX, 'x queued behind y on lower token id')
    await holder.commit()
    expect((await erasingY)?.alreadyErased).toBe(false)
    expect((await erasingX)?.alreadyErased).toBe(false)
    expect(await familyActors(x, client, true)).toEqual([])
    expect(await familyActors(y, client, true)).toEqual([])
  })

  it('queues password reset and client disconnect in id order without deadlocking (#551)', async () => {
    const owner = await seedUser(`oauth-reset-${randomUUID()}@test.local`)
    const client = await seedClient('reset-order-client')
    extraClientIds.push(client)
    await grant(owner, client)
    await grant(owner, client) // 4 live rows on this account
    const resetPlain = randomUUID()
    const resetHash = createHash('sha256').update(resetPlain).digest('hex')
    await insertPasswordResetToken(owner, { tokenHash: resetHash, expiresAt: hour() })
    const highest = (
      await ownerPool.query<{ id: string }>(
        'SELECT id FROM oauth_tokens WHERE user_id = $1 ORDER BY id DESC LIMIT 1',
        [owner],
      )
    ).rows[0]
    expect(highest).toBeDefined()
    if (!highest) throw new Error('expected seeded oauth_tokens rows')
    const holder = holdOpen(owner, (tx) =>
      tx.execute(sql`SELECT 1 FROM oauth_tokens WHERE id = ${highest.id} FOR UPDATE`),
    )
    await holder.ready
    // Reset locks lower token ids in id order and parks on the highest id.
    const resetting = track(resetPasswordAtomic(resetHash, 'new-hash'))
    const [resetPid] = await waitForLockWait({ locktype: ROW_LOCK, blockedBy: holder.pid })
    expect(resetPid).toBeDefined()
    // Disconnect locks tokens in id order too, so it queues behind reset on the
    // lower ids instead of deadlocking.
    const disconnecting = track(revokeClientForUser(owner, client))
    await waitForLockWait({ locktype: ROW_LOCK, blockedBy: resetPid })
    await assertPending(resetting, 'reset waiting on highest token id')
    await assertPending(disconnecting, 'disconnect queued behind reset on lower token id')
    await holder.commit()
    expect(await resetting).toBe(owner)
    expect(await disconnecting).toBe(0)
    expect(await familyActors(owner, client, true)).toEqual([])
  })

  it('orders a mint for an account against writes to its users row (issue #574)', async () => {
    const client = await seedClient('subject-lock-client')
    extraClientIds.push(client)
    // Stands in for the subject's password reset, which writes this row first.
    // FOR NO KEY UPDATE is the lock that UPDATE of password_hash takes: unlike
    // FOR UPDATE it does not conflict with the insert's foreign-key KEY SHARE,
    // so only the mint's own FOR SHARE makes it wait.
    const holder = holdOpen(userB, (tx) =>
      tx.execute(sql`SELECT 1 FROM users WHERE id = ${userB} FOR NO KEY UPDATE`),
    )
    await holder.ready
    const minting = track(seedCode(userB, client, userA))
    await waitForLockWait({ locktype: ROW_LOCK, blockedBy: holder.pid })
    await assertPending(minting, 'mint waits on the subject row')
    await holder.commit()
    expect((await consumeOauthCode(await minting))?.userId).toBe(userB)
  })

  it('locks code rows lowest id first in disconnect and erasure (#574)', async () => {
    const owner = await seedUser(`oauth-codes-${randomUUID()}@test.local`)
    const client = await seedClient('code-order-client')
    extraClientIds.push(client)
    /**
     * Arrange the table so a scan meets another of the owner's codes before
     * the one with the lowest id, which is what tells id order from scan
     * order. Where a row lands is the storage layer's choice, so rewrite the
     * lowest row or add a code until the layout is the one wanted.
     */
    const lowestNotFirst = async (): Promise<{ lowest: string; first: string }> => {
      for (let attempt = 0; attempt < 40; attempt++) {
        const { rows } = await ownerPool.query<{ id: string; first: boolean }>(
          `SELECT id, ctid = min(ctid) OVER () AS first
             FROM oauth_codes WHERE user_id = $1 ORDER BY id`,
          [owner],
        )
        const lowest = rows[0]?.id
        const first = rows.find((row) => row.first)?.id
        if (lowest !== undefined && first !== undefined && first !== lowest) {
          return { lowest, first }
        }
        if (lowest !== undefined && attempt % 2 === 0) {
          await ownerPool.query('UPDATE oauth_codes SET scope = scope WHERE id = $1', [lowest])
        } else {
          await seedCode(owner, client)
        }
      }
      throw new Error('could not place another code before the lowest id')
    }
    /** While the lowest id is held, the writer must hold no other code row. */
    const waitsHoldingNothing = async (write: () => Promise<unknown>) => {
      const { lowest, first } = await lowestNotFirst()
      const holder = holdOpen(owner, (tx) =>
        tx.execute(sql`SELECT 1 FROM oauth_codes WHERE id = ${lowest} FOR UPDATE`),
      )
      await holder.ready
      const writing = track(write())
      await waitForLockWait({ locktype: ROW_LOCK, blockedBy: holder.pid })
      // Scan order would have locked this row before parking on the lowest id.
      await ownerPool.query('SELECT 1 FROM oauth_codes WHERE id = $1 FOR UPDATE NOWAIT', [first])
      await holder.commit()
      return writing
    }
    expect(await waitsHoldingNothing(() => revokeClientForUser(owner, client))).toBe(0)
    await waitsHoldingNothing(() =>
      withTenant(owner, (tx) => eraseAccountData(tx, owner, new Date())),
    )
    const left = await ownerPool.query('SELECT 1 FROM oauth_codes WHERE user_id = $1', [owner])
    expect(left.rowCount).toBe(0)
  })

  it("ends one login's grants on an account and nothing else (issue #568)", async () => {
    const other = await seedUser(`oauth-actor-${randomUUID()}@test.local`)
    const { client, code } = await actedCode('withdrawn-client', userA)
    const refresh = token('refresh', client)
    await insertOauthTokenPair(userB, token('access', client), refresh, undefined, code)
    await grant(userB, client) // the account's own grant
    const theirs = await seedCode(userB, client, other)
    await consumeOauthCode(theirs)
    await insertOauthTokenPair(userB, token('access', client), undefined, undefined, theirs)
    const pending = await seedCode(userB, client, userA)
    const consumed = await seedCode(userB, client, userA)
    await consumeOauthCode(consumed)
    const ownBefore = await familyActors(userA, aOnlyClientId, true)
    expect(ownBefore.length).toBeGreaterThan(0)
    const listed = async () =>
      (await listClientsAuthorizedByUser(userB)).find((c) => c.clientId === client)?.actorUserIds
    expect(await listed()).toEqual([userA, other].sort())

    // This client's pair, plus what earlier tests left for the same login on B.
    expect(await revokeActorGrantsOnAccount(userB, userA)).toBeGreaterThanOrEqual(2)

    expect(new Set(await familyActors(userB, client, true))).toEqual(new Set([null, other]))
    expect(await listed()).toEqual([other])
    // The login's grants on its own account are not the account's to end.
    expect(await familyActors(userA, aOnlyClientId, true)).toEqual(ownBefore)
    // Neither a pending nor an already-consumed code of that login mints now.
    expect(await consumeOauthCode(pending)).toBeUndefined()
    expect(
      await insertOauthTokenPair(userB, token('access', client), undefined, undefined, consumed),
    ).toBeUndefined()
    expect(
      await rotateOauthRefreshToken(
        userB,
        refresh.tokenHash,
        token('access', client),
        token('refresh', client),
      ),
    ).toBeUndefined()
    expect(await revokeActorGrantsOnAccount(userB, userA)).toBe(0)
  })

  it('revokes a pair whose exchange was in flight when the grant was withdrawn', async () => {
    const { client, code } = await actedCode('withdrawn-in-flight-client', userA)
    // Park the exchange at its insert: it holds the account-lifecycle lock.
    const holder = holdOpen(userB, (tx) =>
      tx.execute(sql`SELECT 1 FROM oauth_clients WHERE client_id = ${client} FOR UPDATE`),
    )
    await holder.ready
    const exchanging = track(exchange(client, code))
    const [exchangePid] = await waitForLockWait({ locktype: ROW_LOCK, blockedBy: holder.pid })
    const revoking = track(revokeActorGrantsOnAccount(userB, userA))
    await waitForLockWait({ locktype: 'advisory', blockedBy: exchangePid })
    await assertPending(revoking, 'revoke waits for the exchange to commit')
    await holder.commit()
    expect(await exchanging).toEqual({ actorUserId: userA })
    expect(await revoking).toBe(2)
    expect(await familyActors(userB, client, true)).toEqual([])
  })

  it('deletes one code by hash and leaves the rest of the grant (issue #568)', async () => {
    const { client, code } = await actedCode('narrow-delete-client', userA)
    const refresh = token('refresh', client)
    await insertOauthTokenPair(userB, token('access', client), refresh, undefined, code)
    const kept = await seedCode(userB, client, userA)
    const dropped = await seedCode(userB, client, userA)

    // Another account cannot delete it: the row is not its own.
    await deleteOauthCode(userA, dropped)
    const still = await ownerPool.query('SELECT 1 FROM oauth_codes WHERE code_hash = $1', [dropped])
    expect(still.rowCount).toBe(1)
    await deleteOauthCode(userB, dropped)
    await deleteOauthCode(userB, dropped) // already gone: no error

    expect(await consumeOauthCode(dropped)).toBeUndefined()
    expect(await familyActors(userB, client, true)).toEqual([userA, userA])
    expect((await consumeOauthCode(kept))?.userId).toBe(userB)
  })

  it('mints no code for an account that is not live, whoever approves (issue #568)', async () => {
    const client = await seedClient('dead-target-client')
    extraClientIds.push(client)
    const erased = await seedUser(`oauth-erased-${randomUUID()}@test.local`)
    await withTenant(erased, (tx) => eraseAccountData(tx, erased, new Date()))
    const missing = randomUUID()
    for (const target of [erased, missing]) {
      await expect(seedCode(target, client, userA)).rejects.toThrow('account_deleted')
      await expect(seedCode(target, client)).rejects.toThrow('account_deleted')
    }
    const rows = await ownerPool.query('SELECT 1 FROM oauth_codes WHERE client_id = $1', [client])
    expect(rows.rowCount).toBe(0)
  })
})
