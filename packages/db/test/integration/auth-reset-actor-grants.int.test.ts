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
import { insertOauthTokenPair, rotateOauthRefreshToken } from '../../src/auth-oauth-tokens.js'
import { insertPasswordResetToken, resetPasswordAtomic } from '../../src/auth-reset-tokens.js'
import { rotatePasswordAndRevokeOthers } from '../../src/auth-sessions.js'
import { closeDb, getAdminDb, withTenant } from '../../src/client.js'
import { CredentialChangedError, LoginDisabledError } from '../../src/credential-guard.js'
import { disableLogin, enableLogin } from '../../src/login-disabled.js'
import {
  assertPending,
  holdOpen,
  ROW_LOCK,
  releaseHeld,
  track,
  waitForLockWait,
} from './concurrency.js'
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

const codeRow = (by?: string) => ({
  codeHash: `code-${randomUUID()}`,
  clientId: client,
  redirectUri: 'https://reset.example.com/callback',
  redirectUriSupplied: true,
  codeChallenge: 'challenge',
  scope: 'memory:read',
  expiresAt: hour(),
  ...(by === undefined ? {} : { actorUserId: by }),
})

/** A pending code for `userId`, minted by `by` when that is another login. */
async function code(userId: string, by?: string): Promise<string> {
  const row = codeRow(by)
  await insertOauthCode(userId, row)
  return row.codeHash
}

async function passwordHash(userId: string): Promise<string> {
  const rows = await ownerPool.query<{ password_hash: string }>(
    'SELECT password_hash FROM users WHERE id = $1',
    [userId],
  )
  return rows.rows[0]?.password_hash as string
}

/**
 * Run the REAL reset for `userId` and park it at its token lock: by then it has
 * written the users row and holds it. Returns the reset and its backend pid.
 */
async function parkedReset(userId: string) {
  await grant(userId)
  const highest = await ownerPool.query<{ id: string }>(
    'SELECT id FROM oauth_tokens WHERE user_id = $1 AND revoked_at IS NULL ORDER BY id DESC LIMIT 1',
    [userId],
  )
  const id = highest.rows[0]?.id as string
  const holder = holdOpen(userId, (tx) =>
    tx.execute(sql`SELECT 1 FROM oauth_tokens WHERE id = ${id} FOR UPDATE`),
  )
  await holder.ready
  const resetting = track(reset(userId))
  const [pid] = await waitForLockWait({ locktype: ROW_LOCK, blockedBy: holder.pid })
  if (pid === undefined) throw new Error('reset did not park on the held token row')
  return { holder, resetting, pid }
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

  for (const [label, subject, by] of [
    ['a grant made as actor', () => tenant, () => actor],
    ["the login's own grant", () => actor, () => undefined],
  ] as const) {
    it(`refuses ${label} whose exchange waited behind the reset`, async () => {
      const pending = await code(subject(), by())
      await consumeOauthCode(pending)
      const parked = await parkedReset(actor)
      const exchanging = track(
        insertOauthTokenPair(subject(), token('access'), token('refresh'), undefined, pending),
      )
      // The exchange stops on the users row the reset has written.
      await waitForLockWait({ locktype: ROW_LOCK, blockedBy: parked.pid })
      await assertPending(exchanging, 'exchange waits for the reset to commit')
      await parked.holder.commit()
      expect(await parked.resetting).toBe(actor)
      expect(await exchanging).toBeUndefined()
      expect(await liveActors(subject())).toEqual([])
    })
  }

  it('revokes a pair whose exchange was in flight when the reset started', async () => {
    const pending = await code(tenant, actor)
    await consumeOauthCode(pending)
    // Park the exchange at its insert: it already holds the actor's users row.
    const holder = holdOpen(tenant, (tx) =>
      tx.execute(sql`SELECT 1 FROM oauth_clients WHERE client_id = ${client} FOR UPDATE`),
    )
    await holder.ready
    const exchanging = track(
      insertOauthTokenPair(tenant, token('access'), token('refresh'), undefined, pending),
    )
    const [exchangePid] = await waitForLockWait({ locktype: ROW_LOCK, blockedBy: holder.pid })
    const resetting = track(reset(actor))
    await waitForLockWait({ locktype: ROW_LOCK, blockedBy: exchangePid })
    await assertPending(resetting, 'reset waits for the exchange to commit')
    await holder.commit()
    expect(await exchanging).toEqual({ actorUserId: actor })
    expect(await resetting).toBe(actor)
    expect(await liveActors(tenant)).toEqual([])
  })

  it('mints a code only while the approving password is still current', async () => {
    const stale = { userId: actor, passwordHash: await passwordHash(actor) }
    await insertOauthCode(tenant, codeRow(actor), stale)
    await reset(actor)
    await expect(insertOauthCode(tenant, codeRow(actor), stale)).rejects.toBeInstanceOf(
      CredentialChangedError,
    )
    await expect(insertOauthCode(actor, codeRow(), stale)).rejects.toBeInstanceOf(
      CredentialChangedError,
    )
    const current = { userId: actor, passwordHash: await passwordHash(actor) }
    await insertOauthCode(actor, codeRow(), current)
    const left = await ownerPool.query('SELECT 1 FROM oauth_codes WHERE client_id = $1', [client])
    expect(left.rowCount).toBe(1)
  })

  it('makes a code mint wait for a disable in flight, and then refuses it (issue #580)', async () => {
    const verified = { userId: actor, passwordHash: await passwordHash(actor) }
    // A disable of the login, parked before commit: it has written the row.
    const disabling = holdOpen(actor, (tx) =>
      tx.execute(sql`UPDATE users SET login_disabled_at = now() WHERE id = ${actor}`),
    )
    await disabling.ready
    try {
      // A consent whose password check passed before the disable: its locked
      // read of the login's row waits for the disable instead of missing it.
      const minting = track(insertOauthCode(tenant, codeRow(actor), verified))
      await waitForLockWait({ locktype: ROW_LOCK, blockedBy: disabling.pid })
      await assertPending(minting, 'insertOauthCode')
      await disabling.commit()
      await expect(minting).rejects.toBeInstanceOf(LoginDisabledError)
    } finally {
      await releaseHeld()
      await ownerPool.query('UPDATE users SET login_disabled_at = NULL WHERE id = $1', [actor])
    }
    const left = await ownerPool.query('SELECT 1 FROM oauth_codes WHERE client_id = $1', [client])
    expect(left.rowCount).toBe(0)
  })

  it('mints no code for a login disabled since its password check (issue #529)', async () => {
    const verified = { userId: actor, passwordHash: await passwordHash(actor) }
    await disableLogin(actor)
    try {
      // For another account and for its own: the disabled credential approves neither.
      await expect(insertOauthCode(tenant, codeRow(actor), verified)).rejects.toBeInstanceOf(
        LoginDisabledError,
      )
      await expect(insertOauthCode(actor, codeRow(), verified)).rejects.toBeInstanceOf(
        LoginDisabledError,
      )
      // A code another login approves for the disabled account is unaffected.
      const other = { userId: tenant, passwordHash: await passwordHash(tenant) }
      await insertOauthCode(actor, codeRow(tenant), other)
    } finally {
      await enableLogin(actor)
      await ownerPool.query("DELETE FROM audit_log WHERE user_id = $1 AND action LIKE 'login.%'", [
        actor,
      ])
    }
    const left = await ownerPool.query('SELECT user_id FROM oauth_codes WHERE client_id = $1', [
      client,
    ])
    expect(left.rows).toEqual([{ user_id: actor }])
  })

  // Issue #574, item 7: both directions of the consent/reset race, for a
  // grant made as actor and for the login's own.
  for (const [label, subject, by] of [
    ['a grant made as actor', () => tenant, () => actor],
    ["the login's own grant", () => actor, () => undefined],
  ] as const) {
    it(`refuses a consent for ${label} that verified the old password while the reset was running`, async () => {
      const verified = { userId: actor, passwordHash: await passwordHash(actor) }
      const parked = await parkedReset(actor)
      const minting = track(insertOauthCode(subject(), codeRow(by()), verified))
      await waitForLockWait({ locktype: ROW_LOCK, blockedBy: parked.pid })
      await assertPending(minting, 'code insert waits for the reset to commit')
      await parked.holder.commit()
      expect(await parked.resetting).toBe(actor)
      await expect(minting).rejects.toBeInstanceOf(CredentialChangedError)
      const left = await ownerPool.query('SELECT 1 FROM oauth_codes WHERE client_id = $1', [client])
      expect(left.rowCount).toBe(0)
    })

    it(`makes the reset wait for a consent for ${label} in flight, then deletes its code`, async () => {
      const verified = { userId: actor, passwordHash: await passwordHash(actor) }
      // The reset link exists before the consent starts (minting one takes the
      // lifecycle lock a login's own code mint holds, which is not the wait
      // under test).
      const resetToken = createHash('sha256').update(randomUUID()).digest('hex')
      await insertPasswordResetToken(actor, { tokenHash: resetToken, expiresAt: hour() })
      // Park the mint at its insert: by then it has read the login's users
      // row FOR SHARE with the still-current hash, and holds that row.
      const holder = holdOpen(subject(), (tx) =>
        tx.execute(sql`SELECT 1 FROM oauth_clients WHERE client_id = ${client} FOR UPDATE`),
      )
      await holder.ready
      const minting = track(insertOauthCode(subject(), codeRow(by()), verified))
      const [mintPid] = await waitForLockWait({ locktype: ROW_LOCK, blockedBy: holder.pid })
      // The reset stops on the users row the mint holds: it cannot commit a
      // new password between the mint's check and the mint's insert.
      const resetting = track(resetPasswordAtomic(resetToken, `new-hash-${randomUUID()}`))
      await waitForLockWait({ locktype: ROW_LOCK, blockedBy: mintPid })
      await assertPending(resetting, 'reset waits for the code insert to commit')

      await holder.commit()
      // The mint was first, with a password that was current, so it succeeds.
      await minting
      // The reset then sees the committed code and deletes it with the rest.
      expect(await resetting).toBe(actor)
      const left = await ownerPool.query('SELECT 1 FROM oauth_codes WHERE client_id = $1', [client])
      expect(left.rowCount).toBe(0)
      expect(await passwordHash(actor)).not.toBe(verified.passwordHash)
    })
  }

  // Issue #574, item 8. The tests above pass only because a statement that
  // waited on a lock then reads what the other transaction committed. That is
  // READ COMMITTED; nothing else in the engine states the dependency.
  it('runs the runtime connection at READ COMMITTED', async () => {
    // One pool serves withTenant and the admin handle, so one read covers both.
    const runtime = await withTenant(actor, (tx) =>
      tx.execute(sql`SELECT current_setting('transaction_isolation') AS level,
        current_setting('default_transaction_isolation') AS fallback,
        current_user AS role`),
    )
    expect(runtime.rows).toMatchObject([{ level: 'read committed', fallback: 'read committed' }])
    // No setting on THIS database or the runtime role overrides the default
    // (rows for another database or role on a shared cluster are not ours).
    const role = (runtime.rows[0] as { role: string }).role
    const overrides = await ownerPool.query<{ setconfig: string[] }>(
      `SELECT s.setconfig FROM pg_db_role_setting s
        WHERE s.setdatabase IN (0, (SELECT oid FROM pg_database WHERE datname = current_database()))
          AND s.setrole IN (0, (SELECT oid FROM pg_roles WHERE rolname = $1))
          AND EXISTS (SELECT 1 FROM unnest(s.setconfig) c WHERE c LIKE '%transaction_isolation%')`,
      [role],
    )
    expect(overrides.rows).toEqual([])
  })
})

// Issue #571: a password change ends the login's OAuth grants only on request.
// With the flag it does what the reset does to tokens and codes; without it,
// nothing changes for connected apps.
describe('password change that also revokes OAuth grants (issue #571)', () => {
  const change = async (userId: string, revokeOauthGrants?: boolean) =>
    rotatePasswordAndRevokeOthers(
      userId,
      await passwordHash(userId),
      `changed-${randomUUID()}`,
      undefined,
      revokeOauthGrants,
    )

  it('leaves every grant and code alone by default', async () => {
    await grant(tenant, actor)
    await grant(actor)
    const minted = await code(tenant, actor)
    const own = await code(actor)

    expect(await change(actor)).toBe(true)

    expect(await liveActors(tenant)).toEqual([actor, actor])
    expect(await liveActors(actor)).toEqual([null, null])
    expect((await consumeOauthCode(minted))?.userId).toBe(tenant)
    expect((await consumeOauthCode(own))?.userId).toBe(actor)
  })

  it('on request revokes what the login authorized, its own and elsewhere, and only that', async () => {
    await grant(tenant, actor)
    await grant(tenant, other)
    await grant(tenant)
    await grant(actor)
    await grant(actor, other)
    const minted = await code(tenant, actor)
    const own = await code(actor)
    const untouched = await code(tenant, other)
    // A code already consumed and not exchanged yet.
    const consumed = await code(tenant, actor)
    await consumeOauthCode(consumed)

    expect(await change(actor, true)).toBe(true)

    // The tenant keeps its own grant and the one another login authorized.
    expect(await liveActors(tenant)).toEqual([other, other, null, null])
    // Everything on the login's own account goes, whoever authorized it.
    expect(await liveActors(actor)).toEqual([])
    expect(await consumeOauthCode(minted)).toBeUndefined()
    expect(await consumeOauthCode(own)).toBeUndefined()
    expect(
      await insertOauthTokenPair(tenant, token('access'), token('refresh'), undefined, consumed),
    ).toBeUndefined()
    expect((await consumeOauthCode(untouched))?.userId).toBe(tenant)
  })

  it('revokes nothing when the current password is stale', async () => {
    await grant(tenant, actor)
    await grant(actor)
    const stale = rotatePasswordAndRevokeOthers(actor, 'not-the-hash', 'never-set', undefined, true)
    expect(await stale).toBe(false)
    expect(await liveActors(tenant)).toEqual([actor, actor])
    expect(await liveActors(actor)).toEqual([null, null])
  })

  it('the revoke function acts only for the login the transaction is bound to', async () => {
    await grant(tenant, actor)
    // Its own refusal, not a missing EXECUTE grant (same SQLSTATE).
    const refused = (e: Error) =>
      /caller is not the login/.test(String((e as { cause?: Error }).cause?.message))
    const revoke = (boundTo: string, login: string) =>
      withTenant(boundTo, (tx) => tx.execute(sql`SELECT auth_revoke_login_grants(${login}::uuid)`))
    await expect(revoke(other, actor)).rejects.toSatisfy(refused)
    await expect(revoke(tenant, actor)).rejects.toSatisfy(refused)
    // An unbound caller (the owner connection) is refused too.
    await expect(
      ownerPool.query('SELECT auth_revoke_login_grants($1::uuid)', [actor]),
    ).rejects.toThrow(/caller is not the login/)
    expect(await liveActors(tenant)).toEqual([actor, actor])
  })

  it('the revoke function refuses a NULL login from an unbound caller (issue #591)', async () => {
    // The runtime role with no tenant bound: an unset app.user_id and a NULL
    // argument are both NULL, which the tenant guard alone let through.
    const refused = (e: Error) =>
      /login is required/.test(String((e as { cause?: Error }).cause?.message))
    await expect(
      getAdminDb().execute(sql`SELECT auth_revoke_login_grants(NULL::uuid)`),
    ).rejects.toSatisfy(refused)
  })

  it('revokes a pair whose exchange was in flight when the change started', async () => {
    const pending = await code(tenant, actor)
    await consumeOauthCode(pending)
    // Park the exchange at its insert: it already holds the actor's users row.
    const holder = holdOpen(tenant, (tx) =>
      tx.execute(sql`SELECT 1 FROM oauth_clients WHERE client_id = ${client} FOR UPDATE`),
    )
    await holder.ready
    const exchanging = track(
      insertOauthTokenPair(tenant, token('access'), token('refresh'), undefined, pending),
    )
    const [exchangePid] = await waitForLockWait({ locktype: ROW_LOCK, blockedBy: holder.pid })
    const changing = track(change(actor, true))
    await waitForLockWait({ locktype: ROW_LOCK, blockedBy: exchangePid })
    await assertPending(changing, 'password change waits for the exchange to commit')
    await holder.commit()
    expect(await exchanging).toEqual({ actorUserId: actor })
    expect(await changing).toBe(true)
    expect(await liveActors(tenant)).toEqual([])
  })
})

// Issue #591: a refresh rotation of a login's own grant takes no lock a reset
// or a revoking password change takes, apart from the token rows. It now reads
// the account's users row FOR SHARE before it revokes the predecessor. Both
// write that row before their id-ordered token pass, so they wait for the
// rotation there, and the pass then sees the successor pair.
describe('a refresh rotation in flight against a reset or a password change (issue #591)', () => {
  // Each returns the call to start once the rotation is parked. The reset's
  // link is minted first: minting takes the account-lifecycle lock, which the
  // parked rotation holds.
  const ends: Array<[string, (userId: string) => Promise<() => Promise<unknown>>]> = [
    [
      'a password reset',
      async (userId) => {
        const link = createHash('sha256').update(randomUUID()).digest('hex')
        await insertPasswordResetToken(userId, { tokenHash: link, expiresAt: hour() })
        return () => resetPasswordAtomic(link, `new-hash-${randomUUID()}`)
      },
    ],
    [
      'a password change that revokes grants',
      async (userId) => {
        const current = await passwordHash(userId)
        return () =>
          rotatePasswordAndRevokeOthers(userId, current, `changed-${randomUUID()}`, undefined, true)
      },
    ],
  ]

  for (const [label, prepare] of ends) {
    it(`makes ${label} wait for a rotation in flight, then revokes its successor`, async () => {
      const codeHash = await code(tenant)
      await consumeOauthCode(codeHash)
      const predecessor = token('refresh')
      await insertOauthTokenPair(tenant, token('access'), predecessor, undefined, codeHash)
      const end = await prepare(tenant)

      // Park the rotation at its successor insert: by then it holds the
      // account's users row FOR SHARE and has revoked the predecessor.
      const holder = holdOpen(tenant, (tx) =>
        tx.execute(sql`SELECT 1 FROM oauth_clients WHERE client_id = ${client} FOR UPDATE`),
      )
      await holder.ready
      const rotating = track(
        rotateOauthRefreshToken(tenant, predecessor.tokenHash, token('access'), token('refresh')),
      )
      const [rotationPid] = await waitForLockWait({ locktype: ROW_LOCK, blockedBy: holder.pid })

      const ending = track(end())
      await waitForLockWait({ locktype: ROW_LOCK, blockedBy: rotationPid })
      await assertPending(ending, `${label} waits for the rotation`)
      // It waits before writing the users row, which a FOR SHARE reader can
      // still take. Without the rotation's read it would have written that row
      // and be waiting on the predecessor, outside its id-ordered pass.
      const probe = await ownerPool.query('SELECT 1 FROM users WHERE id = $1 FOR SHARE NOWAIT', [
        tenant,
      ])
      expect(probe.rowCount).toBe(1)

      await holder.commit()
      expect(await rotating).toEqual({ actorUserId: null })
      expect(await ending).toBeTruthy()
      expect(await liveActors(tenant)).toEqual([])
    })
  }
})
