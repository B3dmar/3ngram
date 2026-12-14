// SPDX-License-Identifier: Apache-2.0
// OAuth client GC db helpers against the REAL database. oauth_clients is the global system table (no RLS), so these run the
// audited admin path. Asserts the GC predicate end-to-end: a never-used client
// older than the cutoff is collected; a recently-used client (last_used_at set)
// and a recently-registered never-used client are KEPT. The owner pool back-dates
// created_at so the age gate is deterministic without waiting 30 days.
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  deleteClients,
  getClientByClientId,
  listGarbageCollectableClients,
  purgeExpiredOauthCodes,
  registerClient,
  revokeClientForUser,
  updateLastUsedAt,
} from '../../src/auth-oauth-clients.js'
import { closeDb } from '../../src/client.js'
import { holdOpen, ROW_LOCK, releaseHeld, track, waitForLockWait } from './concurrency.js'
import { closePools, ownerPool, seedUser } from './helpers.js'

const CUTOFF = new Date('2026-06-01T00:00:00.000Z')
const STALE = new Date('2026-05-01T00:00:00.000Z') // before cutoff
const FRESH = new Date('2026-06-10T00:00:00.000Z') // after cutoff

let idleStaleId: string // never used, registered before cutoff -> collected
let usedStaleId: string // used, registered before cutoff -> KEPT
let idleFreshId: string // never used, registered after cutoff -> KEPT
let tokenStaleId: string // last_used_at NULL + stale, BUT has a token row -> KEPT
let tokenUserId: string // owner of the token guarding tokenStaleId
let liveCodeStaleId: string // stale, only a LIVE pending oauth_codes row -> KEPT
let expiredCodeStaleId: string // stale, only an EXPIRED unused oauth_codes row -> collected
let codeUserId: string // owner of the code rows

async function seedClient(name: string, createdAt: Date): Promise<string> {
  const clientId = randomUUID()
  await registerClient({
    clientId,
    clientName: name,
    redirectUris: [`https://${name}.example.com/cb`],
    tokenEndpointAuthMethod: 'none',
    clientSecretHash: null,
  })
  // Back-date created_at deterministically (owner path; registerClient defaults to now()).
  await ownerPool.query('UPDATE oauth_clients SET created_at = $1 WHERE client_id = $2', [
    createdAt,
    clientId,
  ])
  return clientId
}

beforeAll(async () => {
  idleStaleId = await seedClient('idle-stale', STALE)
  usedStaleId = await seedClient('used-stale', STALE)
  idleFreshId = await seedClient('idle-fresh', FRESH)
  // Mark the used-stale client as used: this clears the last_used_at IS NULL gate.
  await updateLastUsedAt(usedStaleId)

  // Data-loss guard: a client whose last_used_at was NEVER stamped (fire-and-forget
  // updateLastUsedAt can drop, pre-existing rows were never backfilled) but which
  // HAS issued a token. last_used_at IS NULL + stale would select it for the
  // 30-day GC, and ON DELETE CASCADE would then orphan a real user's grant. The
  // token-existence guard must keep it out of both the scan and the delete.
  tokenStaleId = await seedClient('token-stale', STALE)
  tokenUserId = await seedUser('gc-token-guard@example.com')
  await ownerPool.query(
    `INSERT INTO oauth_tokens (token_hash, kind, client_id, user_id, scope, expires_at)
     VALUES ($1, 'access', $2, $3, 'mcp', now() + interval '1 hour')`,
    [`gc-token-guard-${tokenStaleId}`, tokenStaleId, tokenUserId],
  )

  // oauth_codes guard distinguishes LIVE from EXPIRED codes: an abandoned code,
  // expired and unused, must NOT pin a client out of GC until the purge takes it
  // a day after its expiry.
  codeUserId = await seedUser('gc-code-guard@example.com')

  // A stale client whose ONLY grant is a LIVE pending code (unused, unexpired):
  // mid-flight authorization, KEPT.
  liveCodeStaleId = await seedClient('live-code-stale', STALE)
  await ownerPool.query(
    `INSERT INTO oauth_codes
       (code_hash, client_id, user_id, redirect_uri, code_challenge, scope, expires_at, used_at)
     VALUES ($1, $2, $3, 'https://cb', 'chal', 'mcp', now() + interval '5 minutes', NULL)`,
    [`gc-live-code-${liveCodeStaleId}`, liveCodeStaleId, codeUserId],
  )

  // A stale client whose ONLY grant is an EXPIRED, unused code (hit /authorize,
  // never exchanged): no token, no live code -> collectable.
  expiredCodeStaleId = await seedClient('expired-code-stale', STALE)
  await ownerPool.query(
    `INSERT INTO oauth_codes
       (code_hash, client_id, user_id, redirect_uri, code_challenge, scope, expires_at, used_at)
     VALUES ($1, $2, $3, 'https://cb', 'chal', 'mcp', now() - interval '1 hour', NULL)`,
    [`gc-expired-code-${expiredCodeStaleId}`, expiredCodeStaleId, codeUserId],
  )
})

afterAll(async () => {
  await ownerPool.query('DELETE FROM oauth_tokens WHERE client_id = $1', [tokenStaleId])
  await ownerPool.query('DELETE FROM oauth_codes WHERE client_id = ANY($1)', [
    [liveCodeStaleId, expiredCodeStaleId],
  ])
  await ownerPool.query('DELETE FROM oauth_clients WHERE client_id = ANY($1)', [
    [idleStaleId, usedStaleId, idleFreshId, tokenStaleId, liveCodeStaleId, expiredCodeStaleId],
  ])
  await ownerPool.query('DELETE FROM users WHERE id = ANY($1)', [[tokenUserId, codeUserId]])
  await closeDb()
  await closePools()
})

describe('oauth client GC (admin path, real DB)', () => {
  it('lists only never-used clients older than the cutoff', async () => {
    const candidates = await listGarbageCollectableClients(CUTOFF)
    expect(candidates).toContain(idleStaleId)
    // A used client (last_used_at set) is excluded even though it is old.
    expect(candidates).not.toContain(usedStaleId)
    // A never-used but recently-registered client is excluded (age gate).
    expect(candidates).not.toContain(idleFreshId)
    // last_used_at IS NULL + stale, but it HAS a token row: the token-existence
    // guard excludes it so its grant is never CASCADE-orphaned (data-loss fix).
    expect(candidates).not.toContain(tokenStaleId)
    // Stale with only a LIVE pending code (mid-flight authorize): KEPT.
    expect(candidates).not.toContain(liveCodeStaleId)
    // Stale with only an EXPIRED, unused code (abandoned authorize, never
    // exchanged, not yet a day old, so the purge has not removed it): collectable — a dead code must not
    // pin a client out of GC forever.
    expect(candidates).toContain(expiredCodeStaleId)
  })

  it('keeps a client with only a live pending code; collects one with only an expired code', async () => {
    // The live-code client survives the delete (re-asserts the grant guard).
    expect(await deleteClients([liveCodeStaleId])).toBe(0)
    expect(await getClientByClientId(liveCodeStaleId)).toBeDefined()
    // The expired-code-only client is deletable (its code is not a live grant).
    // Its orphan code row goes with it via ON DELETE CASCADE — harmless, it was
    // already expired and unusable.
    expect(await deleteClients([expiredCodeStaleId])).toBe(1)
    expect(await getClientByClientId(expiredCodeStaleId)).toBeUndefined()
  })

  it('does not delete a stale, last_used_at-NULL client that has a token row', async () => {
    // Force the id past the scan straight into the delete: even if the scan were
    // bypassed, the DELETE predicate re-asserts the token-existence guard.
    const deleted = await deleteClients([tokenStaleId])
    expect(deleted).toBe(0)
    expect(await getClientByClientId(tokenStaleId)).toBeDefined()
  })

  it('deletes the collected clients and keeps the rest', async () => {
    const deleted = await deleteClients([idleStaleId])
    expect(deleted).toBe(1)
    expect(await getClientByClientId(idleStaleId)).toBeUndefined()
    // The used and fresh clients survive the GC.
    expect(await getClientByClientId(usedStaleId)).toBeDefined()
    expect(await getClientByClientId(idleFreshId)).toBeDefined()
  })

  it('deleting an empty set is a no-op', async () => {
    expect(await deleteClients([])).toBe(0)
  })

  it('skips a client that became used between scan and delete (TOCTOU guard)', async () => {
    // Simulate the race: a never-used stale client is selected by the scan, then
    // completes a token exchange (last_used_at stamped) before the delete runs.
    const racedId = await seedClient('raced-stale', STALE)
    try {
      const candidates = await listGarbageCollectableClients(CUTOFF)
      expect(candidates).toContain(racedId)
      // Token exchange lands in the window: last_used_at is now set.
      await updateLastUsedAt(racedId)
      // The delete re-asserts last_used_at IS NULL, so the now-active client is skipped.
      const deleted = await deleteClients([racedId])
      expect(deleted).toBe(0)
      expect(await getClientByClientId(racedId)).toBeDefined()
    } finally {
      await ownerPool.query('DELETE FROM oauth_clients WHERE client_id = $1', [racedId])
    }
  })
})

// Issue #572: nothing else removes a used or an abandoned code. The purge is
// global (it runs with no tenant bound), so these tests assert on their own
// rows by hash and never on an exact total.
describe('expired authorization code purge (issue #572)', () => {
  let purgeClient: string
  const seeded: string[] = []

  /** A code for the purge client; `expires` is an interval relative to now. */
  async function seedCodeRow(expires: string, used = false): Promise<string> {
    const hash = `gc-purge-${randomUUID()}`
    await ownerPool.query(
      `INSERT INTO oauth_codes
         (code_hash, client_id, user_id, redirect_uri, code_challenge, scope, expires_at, used_at)
       VALUES ($1, $2, $3, 'https://cb', 'chal', 'mcp', now() + $4::interval,
               CASE WHEN $5 THEN now() + $4::interval ELSE NULL END)`,
      [hash, purgeClient, codeUserId, expires, used],
    )
    seeded.push(hash)
    return hash
  }

  const remaining = async (hashes: string[]) =>
    (
      await ownerPool.query<{ code_hash: string }>(
        'SELECT code_hash FROM oauth_codes WHERE code_hash = ANY($1)',
        [hashes],
      )
    ).rows.map((r) => r.code_hash)

  /** Purge until a short batch: every eligible, unlocked code is gone. */
  async function purgeAll(): Promise<void> {
    while ((await purgeExpiredOauthCodes(100)) === 100) {
      // keep going
    }
  }

  beforeAll(async () => {
    purgeClient = await seedClient('purge-codes', FRESH)
  })

  afterEach(async () => {
    await releaseHeld()
    await ownerPool.query('DELETE FROM oauth_codes WHERE code_hash = ANY($1)', [seeded])
  })

  afterAll(async () => {
    await ownerPool.query('DELETE FROM oauth_clients WHERE client_id = $1', [purgeClient])
  })

  it('deletes codes expired more than a day ago, used or not, and nothing newer', async () => {
    const oldUnused = await seedCodeRow('-2 days')
    const oldUsed = await seedCodeRow('-3 days', true)
    const recentlyExpired = await seedCodeRow('-23 hours')
    const live = await seedCodeRow('5 minutes')

    await purgeAll()

    expect((await remaining([oldUnused, oldUsed, recentlyExpired, live])).sort()).toEqual(
      [recentlyExpired, live].sort(),
    )
  })

  it('takes at most the limit per call', async () => {
    const old = [
      await seedCodeRow('-2 days'),
      await seedCodeRow('-2 days'),
      await seedCodeRow('-2 days'),
    ]
    // At least three are eligible, so a limit of two deletes exactly two.
    expect(await purgeExpiredOauthCodes(2)).toBe(2)
    await purgeAll()
    expect(await remaining(old)).toEqual([])
  })

  it('skips a code another transaction holds and takes it on a later pass', async () => {
    const held = await seedCodeRow('-2 days')
    const free = await seedCodeRow('-2 days')
    const holder = holdOpen(codeUserId, (tx) =>
      tx.execute(sql`SELECT 1 FROM oauth_codes WHERE code_hash = ${held} FOR UPDATE`),
    )
    await holder.ready

    // Returns without waiting on the held row: no lock wait, so no deadlock.
    await purgeAll()
    expect(await remaining([held, free])).toEqual([held])

    await holder.commit()
    await purgeAll()
    expect(await remaining([held])).toEqual([])
  })

  it('refuses a limit outside 1 to 10000', async () => {
    const live = await seedCodeRow('5 minutes')
    for (const limit of [0, -1, 10_001]) {
      await expect(purgeExpiredOauthCodes(limit)).rejects.toMatchObject({
        cause: { code: '22023' },
      })
    }
    expect(await remaining([live])).toEqual([live])
  })

  it('indexes the account and actor lookups', async () => {
    const indexes = await ownerPool.query<{ indexname: string; indexdef: string }>(
      "SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'oauth_codes' ORDER BY indexname",
    )
    const byName = new Map(indexes.rows.map((r) => [r.indexname, r.indexdef]))
    expect(byName.get('oauth_codes_user_id_idx')).toMatch(/\(user_id\)$/)
    expect(byName.get('oauth_codes_actor_user_id_idx')).toMatch(
      /\(actor_user_id\) WHERE \(actor_user_id IS NOT NULL\)$/,
    )
  })
})

describe('the idle-client cleanup against a disconnect (issue #572)', () => {
  let user: string
  const clients: string[] = []
  // Ids are uuidv7, so rows usually sit in the heap in id order. These two are
  // inserted high id first: a DELETE's cascade, which takes rows in scan order,
  // meets them in the opposite order to a path that locks in id order.
  const LOW = '00000000-0000-7000-8000-000000000572'
  const HIGH = 'ffffffff-ffff-7fff-bfff-000000000572'

  /** An expired, unused code for `client`; `expires` is an interval from now. */
  async function insertCode(client: string, expires = '-1 hour', id?: string): Promise<void> {
    await ownerPool.query(
      `INSERT INTO oauth_codes
         (id, code_hash, client_id, user_id, redirect_uri, code_challenge, scope, expires_at)
       VALUES (coalesce($1::uuid, uuidv7()), $2, $3, $4, 'https://cb', 'chal', 'mcp',
               now() + $5::interval)`,
      [id ?? null, `gc-order-${randomUUID()}`, client, user, expires],
    )
  }

  /** An idle client the cleanup can remove, holding the HIGH and LOW codes. */
  async function idleClientWithCodes(name: string): Promise<string> {
    const client = await seedClient(name, STALE)
    clients.push(client)
    await insertCode(client, '-1 hour', HIGH)
    await insertCode(client, '-1 hour', LOW)
    return client
  }

  const holdLowCode = () =>
    holdOpen(user, (tx) => tx.execute(sql`SELECT 1 FROM oauth_codes WHERE id = ${LOW} FOR UPDATE`))

  const codesLeft = async () =>
    (await ownerPool.query('SELECT id FROM oauth_codes WHERE id = ANY($1)', [[LOW, HIGH]])).rows

  beforeAll(async () => {
    user = await seedUser('gc-order@example.com')
  })

  afterEach(async () => {
    await releaseHeld()
    await ownerPool.query('DELETE FROM oauth_codes WHERE client_id = ANY($1)', [clients])
    await ownerPool.query('DELETE FROM oauth_clients WHERE client_id = ANY($1)', [clients])
  })

  afterAll(async () => {
    await ownerPool.query('DELETE FROM users WHERE id = $1', [user])
  })

  it('locks the codes in id order before deleting the client', async () => {
    const client = await idleClientWithCodes('gc-order')
    const holder = holdLowCode()
    await holder.ready

    const gc = track(deleteClients([client]))
    await waitForLockWait({ locktype: ROW_LOCK, blockedBy: holder.pid })
    // Waiting on the lowest code, the cleanup holds no other code yet.
    await ownerPool.query('SELECT 1 FROM oauth_codes WHERE id = $1 FOR UPDATE NOWAIT', [HIGH])

    await holder.commit()
    expect(await gc).toBe(1)
    expect(await codesLeft()).toEqual([])
  })

  it('does not deadlock with a disconnect over the same codes', async () => {
    const client = await idleClientWithCodes('gc-disconnect')
    const holder = holdLowCode()
    await holder.ready

    // The disconnect queues first on the lowest code, then the cleanup.
    const disconnect = track(revokeClientForUser(user, client))
    await waitForLockWait({ locktype: ROW_LOCK, blockedBy: holder.pid })
    const gc = track(deleteClients([client]))
    await waitForLockWait({ locktype: ROW_LOCK, count: 2 })

    await holder.commit()
    // In scan order the cleanup would hold the high code while the disconnect,
    // given the low one, waited for it: a deadlock (40P01) for one of them.
    expect(await disconnect).toBe(0)
    expect(await gc).toBe(1)
    expect(await codesLeft()).toEqual([])
  })

  it('locks only the codes of clients the cleanup can remove', async () => {
    const idle = await idleClientWithCodes('gc-lock-idle')
    const used = await seedClient('gc-lock-used', STALE)
    const pending = await seedClient('gc-lock-live', STALE)
    clients.push(used, pending)
    await updateLastUsedAt(used)
    await insertCode(used)
    await insertCode(pending)
    await insertCode(pending, '5 minutes') // a live code: a sign-in in flight

    // Held open so its locks can be probed; the definer ignores the tenant.
    const picker = holdOpen(user, (tx) =>
      tx.execute<{ ids: string[] }>(
        sql`SELECT auth_lock_collectable_client_codes(${sql.param([idle, used, pending])}::text[]) AS ids`,
      ),
    )
    expect((await picker.ready).rows).toEqual([{ ids: [idle] }])
    const probe = (client: string) =>
      ownerPool.query('SELECT 1 FROM oauth_codes WHERE client_id = $1 FOR UPDATE NOWAIT', [client])
    await expect(probe(idle)).rejects.toMatchObject({ code: '55P03' })
    await probe(used)
    await probe(pending)
    await picker.rollback()
  })

  it('leaves a client that becomes collectable after it picks to the next pass', async () => {
    const idle = await idleClientWithCodes('gc-pick-idle')
    const late = await seedClient('gc-pick-late', STALE)
    clients.push(late)
    await insertCode(late)
    await insertCode(late, '5 minutes') // live when the cleanup picks
    const holder = holdLowCode()
    await holder.ready

    const gc = track(deleteClients([idle, late]))
    await waitForLockWait({ locktype: ROW_LOCK, blockedBy: holder.pid })
    // Its live code is consumed while the cleanup waits: `late` is collectable
    // now, but its codes are not locked, so the cascade must not reach them.
    await ownerPool.query('UPDATE oauth_codes SET used_at = now() WHERE client_id = $1', [late])

    await holder.commit()
    expect(await gc).toBe(1)
    expect(await getClientByClientId(late)).toBeDefined()
  })

  it('lets no code join a client it picked until it is done', async () => {
    const client = await idleClientWithCodes('gc-join')
    const holder = holdLowCode()
    await holder.ready

    const gc = track(deleteClients([client]))
    await waitForLockWait({ locktype: ROW_LOCK, blockedBy: holder.pid })
    // Minted and consumed with no token, so not a live grant: had it gone in,
    // the cascade would have taken it unlocked.
    const joining = track(
      ownerPool.query(
        `INSERT INTO oauth_codes
           (code_hash, client_id, user_id, redirect_uri, code_challenge, scope, expires_at, used_at)
         VALUES ($1, $2, $3, 'https://cb', 'chal', 'mcp', now() + interval '1 minute', now())`,
        [`gc-join-${randomUUID()}`, client, user],
      ),
    )
    await waitForLockWait({ locktype: ROW_LOCK, count: 2 })

    await holder.commit()
    expect(await gc).toBe(1)
    await expect(joining).rejects.toMatchObject({ code: '23503' }) // its client is gone
  })

  it('skips a client whose row an insert in flight holds', async () => {
    const client = await seedClient('gc-inflight', STALE)
    clients.push(client)
    const minting = holdOpen(user, (tx) =>
      tx.execute(sql`INSERT INTO oauth_codes
        (code_hash, client_id, user_id, redirect_uri, code_challenge, scope, expires_at)
        VALUES (${`gc-inflight-${randomUUID()}`}, ${client}, ${user}, 'https://cb', 'chal', 'mcp',
                now() + interval '5 minutes')`),
    )
    await minting.ready

    expect(await deleteClients([client])).toBe(0)
    await minting.commit()
    expect(await getClientByClientId(client)).toBeDefined()
  })
})
