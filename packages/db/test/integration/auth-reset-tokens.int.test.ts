// SPDX-License-Identifier: Apache-2.0
// Atomic password-reset resolver (migrations/0016 auth_reset_password)
// against the REAL runtime role (app_user, NOBYPASSRLS) — the owner bypasses RLS
// and would prove nothing (docs/concepts/testing.mdx). Proves the account-takeover hardening:
// a successful reset consumes the presented token, rotates the password, revokes
// EVERY session, and burns EVERY other outstanding reset token for that user, in
// ONE serialized transaction. Exactly one of two concurrent resets can take
// effect; the sibling — whether a late-arriving link or a near-simultaneous race
// — is dead. A second user's token MUST be untouched (the purge is tenant-scoped).
import { createHash, randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eraseAccountData } from '../../src/account-delete.js'
import { insertEmailVerificationToken } from '../../src/auth-email-verification.js'
import {
  insertPasswordResetToken,
  peekResetToken,
  resetPasswordAtomic,
} from '../../src/auth-reset-tokens.js'
import { insertSession } from '../../src/auth-sessions.js'
import {
  closeDb,
  getAdminDb,
  lockAccountLifecycle,
  lockEmailVerification,
  lockPasswordReset,
  withTenant,
} from '../../src/client.js'
import { disableLogin, enableLogin } from '../../src/login-disabled.js'
import { assertPending, holdOpen, releaseHeld, track, waitForLockWait } from './concurrency.js'
import { closePools, ownerPool, seedUser } from './helpers.js'

const hash = (token: string) => createHash('sha256').update(token).digest('hex')
const inAnHour = () => new Date(Date.now() + 60 * 60 * 1000)

let userA: string
let userB: string

beforeAll(async () => {
  userA = await seedUser('reset-atomic-a@test.local')
  userB = await seedUser('reset-atomic-b@test.local')
})

beforeEach(async () => {
  // Clear any tokens/sessions a prior test left and reset both hashes to a known
  // sentinel so each test starts from a deterministic password.
  await ownerPool.query('DELETE FROM password_reset_tokens WHERE user_id = ANY($1)', [
    [userA, userB],
  ])
  await ownerPool.query('DELETE FROM user_sessions WHERE user_id = ANY($1)', [[userA, userB]])
  await ownerPool.query("UPDATE users SET password_hash = 'H0' WHERE id = ANY($1)", [
    [userA, userB],
  ])
})

afterAll(async () => {
  const ids = [userA, userB]
  await ownerPool.query('DELETE FROM password_reset_tokens WHERE user_id = ANY($1)', [ids])
  await ownerPool.query('DELETE FROM user_sessions WHERE user_id = ANY($1)', [ids])
  await ownerPool.query('DELETE FROM users WHERE id = ANY($1)', [ids])
  await closeDb()
  await closePools()
})

/** Read a user's current password hash (owner, bypasses RLS for the assertion). */
async function currentHash(userId: string): Promise<string | undefined> {
  const r = await ownerPool.query('SELECT password_hash FROM users WHERE id = $1', [userId])
  return r.rows[0]?.password_hash
}

/** Count the user's still-unconsumed reset tokens. */
async function liveTokenCount(userId: string): Promise<number> {
  const r = await ownerPool.query(
    'SELECT count(*)::int AS n FROM password_reset_tokens WHERE user_id = $1 AND consumed_at IS NULL',
    [userId],
  )
  return r.rows[0].n
}

describe('auth_reset_password — account-takeover hardening (issue #267)', () => {
  it('a successful reset rotates the password, revokes ALL sessions, and burns ALL siblings', async () => {
    // The user requested a reset twice → two live tokens, plus two live sessions.
    const tokenA = randomUUID()
    const tokenB = randomUUID()
    await insertPasswordResetToken(userA, { tokenHash: hash(tokenA), expiresAt: inAnHour() })
    await insertPasswordResetToken(userA, { tokenHash: hash(tokenB), expiresAt: inAnHour() })
    await ownerPool.query(
      `INSERT INTO user_sessions (user_id, token_hash, expires_at) VALUES ($1,$2,$3),($1,$4,$3)`,
      [userA, hash('sess-1'), inAnHour(), hash('sess-2')],
    )

    const ownerId = await resetPasswordAtomic(hash(tokenA), 'H_A')
    expect(ownerId).toBe(userA)
    expect(await currentHash(userA)).toBe('H_A') // rotated
    expect(await liveTokenCount(userA)).toBe(0) // A consumed + sibling B burned
    const sessions = await ownerPool.query(
      'SELECT count(*)::int AS n FROM user_sessions WHERE user_id = $1',
      [userA],
    )
    expect(sessions.rows[0].n).toBe(0) // every session revoked
  })

  it('the sibling link is DEAD afterwards: a later reset with token B does nothing (the takeover vector)', async () => {
    // This is exactly the vector the old consume→read→rotate split lost: a second
    // live link, presented AFTER the first reset committed, would read the fresh
    // hash and re-rotate. Under the atomic resolver, B was burned by A's reset, so
    // presenting it now resolves to no user and the password stays the winner's.
    const tokenA = randomUUID()
    const tokenB = randomUUID()
    await insertPasswordResetToken(userA, { tokenHash: hash(tokenA), expiresAt: inAnHour() })
    await insertPasswordResetToken(userA, { tokenHash: hash(tokenB), expiresAt: inAnHour() })

    expect(await resetPasswordAtomic(hash(tokenA), 'H_A')).toBe(userA)
    // B is the attacker's still-held sibling link.
    expect(await resetPasswordAtomic(hash(tokenB), 'H_ATTACKER')).toBeUndefined()
    expect(await currentHash(userA)).toBe('H_A') // NOT H_ATTACKER — no takeover
  })

  it('two concurrent resets for the same user: exactly one wins, no deadlock, sibling dead', async () => {
    // A third never-presented token C must also be burned by the winner.
    const tokenA = randomUUID()
    const tokenB = randomUUID()
    const tokenC = randomUUID()
    for (const t of [tokenA, tokenB, tokenC]) {
      await insertPasswordResetToken(userA, { tokenHash: hash(t), expiresAt: inAnHour() })
    }

    // Both calls go through the runtime (app_user) pool on different connections,
    // so they genuinely race on the per-user advisory lock.
    const [rA, rB] = await Promise.allSettled([
      resetPasswordAtomic(hash(tokenA), 'H_A'),
      resetPasswordAtomic(hash(tokenB), 'H_B'),
    ])

    // Neither call may reject — a 40P01 deadlock here would mean the advisory
    // lock was removed and the lock-free sibling-burn/users-UPDATE cycle returned.
    expect(rA.status).toBe('fulfilled')
    expect(rB.status).toBe('fulfilled')
    const results = [
      rA.status === 'fulfilled' ? rA.value : undefined,
      rB.status === 'fulfilled' ? rB.value : undefined,
    ]
    const winners = results.filter((v) => v === userA)
    const losers = results.filter((v) => v === undefined)
    expect(winners).toHaveLength(1) // exactly one reset took effect
    expect(losers).toHaveLength(1) // the other lost the race

    const finalHash = await currentHash(userA)
    expect(['H_A', 'H_B']).toContain(finalHash) // the winner's, never partial
    expect(await liveTokenCount(userA)).toBe(0) // A, B, AND the unpresented C all burned
  })

  it("does NOT touch another user's outstanding reset token (purge is tenant-scoped)", async () => {
    const tokenA = randomUUID()
    const tokenB = randomUUID() // belongs to user B, an unrelated account
    await insertPasswordResetToken(userA, { tokenHash: hash(tokenA), expiresAt: inAnHour() })
    await insertPasswordResetToken(userB, { tokenHash: hash(tokenB), expiresAt: inAnHour() })

    expect(await resetPasswordAtomic(hash(tokenA), 'H_A')).toBe(userA)

    // User B never reset: their token must still be live and usable.
    expect(await liveTokenCount(userB)).toBe(1)
    expect(await resetPasswordAtomic(hash(tokenB), 'H_B')).toBe(userB)
    expect(await currentHash(userB)).toBe('H_B')
  })

  it('peekResetToken is read-only: returns the owner for a live token, undefined otherwise, never consuming', async () => {
    const live = randomUUID()
    await insertPasswordResetToken(userA, { tokenHash: hash(live), expiresAt: inAnHour() })

    // A live token peeks to its owner — and stays live (peek must not consume).
    expect(await peekResetToken(hash(live))).toBe(userA)
    expect(await peekResetToken(hash(live))).toBe(userA)
    expect(await liveTokenCount(userA)).toBe(1)

    // Unknown / expired peek to undefined.
    expect(await peekResetToken(hash(randomUUID()))).toBeUndefined()
    const expired = randomUUID()
    await insertPasswordResetToken(userA, {
      tokenHash: hash(expired),
      expiresAt: new Date(Date.now() - 1000),
    })
    expect(await peekResetToken(hash(expired))).toBeUndefined()

    // After a real reset consumes it, the peek goes undefined.
    expect(await resetPasswordAtomic(hash(live), 'H_A')).toBe(userA)
    expect(await peekResetToken(hash(live))).toBeUndefined()
  })

  it('an unknown, expired, or already-consumed token resolves to no user (no write)', async () => {
    // unknown
    expect(await resetPasswordAtomic(hash(randomUUID()), 'H_X')).toBeUndefined()
    // expired
    const expired = randomUUID()
    await insertPasswordResetToken(userA, {
      tokenHash: hash(expired),
      expiresAt: new Date(Date.now() - 1000),
    })
    expect(await resetPasswordAtomic(hash(expired), 'H_X')).toBeUndefined()
    expect(await currentHash(userA)).toBe('H0') // untouched

    // already-consumed (replay)
    const once = randomUUID()
    await insertPasswordResetToken(userA, { tokenHash: hash(once), expiresAt: inAnHour() })
    expect(await resetPasswordAtomic(hash(once), 'H_A')).toBe(userA)
    expect(await resetPasswordAtomic(hash(once), 'H_REPLAY')).toBeUndefined()
    expect(await currentHash(userA)).toBe('H_A')
  })
})

describe('direct sign-in disabled for an account (issue #529)', () => {
  const newToken = () => ({ tokenHash: hash(randomUUID()), expiresAt: inAnHour() })
  const stamp = async (userId: string) =>
    (await ownerPool.query('SELECT login_disabled_at FROM users WHERE id = $1', [userId])).rows[0]
      ?.login_disabled_at as Date | null

  it('sets the flag once, burns reset tokens, mints none, and audits by id', async () => {
    const pending = newToken()
    expect(await insertPasswordResetToken(userA, pending)).toBe(true)
    expect(await insertPasswordResetToken(userB, newToken())).toBe(true)

    expect(await disableLogin(userA)).toBe(true)
    const first = await stamp(userA)
    expect(first).toBeInstanceOf(Date)
    expect(await disableLogin(userA)).toBe(false)
    expect(await stamp(userA)).toEqual(first)

    // The token minted before the disable is dead; a reset with it changes nothing.
    expect(await liveTokenCount(userA)).toBe(0)
    expect(await resetPasswordAtomic(pending.tokenHash, 'H-after-disable')).toBeUndefined()
    expect(await currentHash(userA)).toBe('H0')
    // None is minted while the flag is set.
    expect(await insertPasswordResetToken(userA, newToken())).toBe(false)
    expect(await liveTokenCount(userA)).toBe(0)
    // Another account is untouched.
    expect(await stamp(userB)).toBeNull()
    expect(await liveTokenCount(userB)).toBe(1)

    expect(await enableLogin(userA)).toBe(true)
    expect(await enableLogin(userA)).toBe(false)
    expect(await stamp(userA)).toBeNull()
    expect(await insertPasswordResetToken(userA, newToken())).toBe(true)

    const audit = await ownerPool.query(
      `SELECT action, actor_kind, resource, ip, metadata FROM audit_log
        WHERE user_id = $1 AND action LIKE 'login.%' ORDER BY created_at, id`,
      [userA],
    )
    const idsOnly = { actor_kind: 'system', resource: null, ip: null, metadata: null }
    expect(audit.rows).toEqual([
      { action: 'login.disable', ...idsOnly },
      { action: 'login.enable', ...idsOnly },
    ])
    await ownerPool.query("DELETE FROM audit_log WHERE user_id = $1 AND action LIKE 'login.%'", [
      userA,
    ])
  })

  it('drops verification links and refuses a session while disabled', async () => {
    const pending = await seedUser(`login-disabled-${randomUUID()}@test.local`)
    await ownerPool.query('UPDATE users SET email_verified_at = NULL WHERE id = $1', [pending])
    await insertEmailVerificationToken(pending, {
      tokenHash: hash(randomUUID()),
      clientProofHash: hash(randomUUID()),
      expiresAt: inAnHour(),
    })
    const links = async () =>
      (
        await ownerPool.query('SELECT 1 FROM email_verification_tokens WHERE user_id = $1', [
          pending,
        ])
      ).rowCount
    const sessions = async () =>
      (await ownerPool.query('SELECT 1 FROM user_sessions WHERE user_id = $1', [pending])).rowCount
    expect(await links()).toBe(1)

    await disableLogin(pending)
    expect(await links()).toBe(0)
    await expect(insertSession(pending, hash(randomUUID()), inAnHour())).rejects.toThrow(
      'login_disabled',
    )
    expect(await sessions()).toBe(0)

    await enableLogin(pending)
    await insertSession(pending, hash(randomUUID()), inAnHour())
    expect(await sessions()).toBe(1)
    await ownerPool.query("DELETE FROM audit_log WHERE user_id = $1 AND action LIKE 'login.%'", [
      pending,
    ])
    await ownerPool.query('DELETE FROM users WHERE id = $1', [pending])
  })

  it('refuses an account that is erased or does not exist', async () => {
    const erased = await seedUser(`login-disabled-${randomUUID()}@test.local`)
    await withTenant(erased, (tx) => eraseAccountData(tx, erased, new Date()))
    for (const target of [erased, randomUUID()]) {
      await expect(disableLogin(target)).rejects.toThrow('account_deleted')
      await expect(enableLogin(target)).rejects.toThrow('account_deleted')
    }
    expect(await stamp(erased)).toBeNull()
    await ownerPool.query('DELETE FROM users WHERE id = $1', [erased])
  })
})

// Issues #580 and #585: disableLogin and account erasure against the
// email-verification paths, with real concurrent transactions. The verify
// resolver locks a token row and then `users`; the signup retry locks `users`
// and then the tokens. disableLogin and the erasure write both tables, so they
// take their advisory lock first and never meet either one row by row.
describe('disableLogin and erasure against email verification (issues #580, #585)', () => {
  let pending: string

  const stamp = async (userId: string) =>
    (await ownerPool.query('SELECT login_disabled_at FROM users WHERE id = $1', [userId])).rows[0]
      ?.login_disabled_at as Date | null
  const links = async (unconsumedOnly = false) =>
    (
      await ownerPool.query(
        `SELECT 1 FROM email_verification_tokens WHERE user_id = $1
          AND ($2::boolean IS FALSE OR consumed_at IS NULL)`,
        [pending, unconsumedOnly],
      )
    ).rowCount
  const link = () => ({
    tokenHash: hash(randomUUID()),
    clientProofHash: hash(randomUUID()),
    expiresAt: inAnHour(),
  })
  // A Drizzle query runs once per `.then()`: hand `track` a native promise, or
  // the test would watch one execution wait and assert on another.
  const run = <T>(query: PromiseLike<T>): Promise<T> => track(Promise.resolve(query))
  const retry = (expected: string, next: string) => {
    const t = link()
    return sql`SELECT auth_retry_unverified_signup(${pending}, ${expected}, ${next},
      ${t.tokenHash}, ${t.clientProofHash}, ${t.expiresAt}) AS retried`
  }

  beforeEach(async () => {
    pending = await seedUser(`disable-verify-${randomUUID()}@test.local`)
    await ownerPool.query(
      "UPDATE users SET email_verified_at = NULL, password_hash = 'H0' WHERE id = $1",
      [pending],
    )
  })

  afterEach(async () => {
    await releaseHeld()
    await ownerPool.query("DELETE FROM audit_log WHERE user_id = $1 AND action LIKE 'login.%'", [
      pending,
    ])
    await ownerPool.query('DELETE FROM users WHERE id = $1', [pending])
  })

  it('waits for a verification in flight on the advisory lock, then disables', async () => {
    const t = link()
    await insertEmailVerificationToken(pending, t)
    // The REAL resolver, parked before commit: it holds the token row, the
    // advisory lock and the users row.
    const verifying = holdOpen(pending, (tx) =>
      tx.execute(sql`SELECT user_id FROM auth_verify_email(${t.tokenHash}, ${t.clientProofHash})`),
    )
    expect((await verifying.ready).rows).toEqual([{ user_id: pending }])

    const disabling = track(disableLogin(pending))
    // On the advisory lock, so before it wrote `users`: it holds no row the
    // resolver could still need. (Without the lock it waits on the users ROW,
    // holding nothing yet here, but in the other order that is the deadlock.)
    await waitForLockWait({ locktype: 'advisory', blockedBy: verifying.pid })
    await assertPending(disabling, 'disableLogin')

    await verifying.commit()
    expect(await disabling).toBe(true)
    // The verification happened first and stands; the account is disabled.
    const row = await ownerPool.query<{ verified: boolean; disabled: boolean }>(
      `SELECT email_verified_at IS NOT NULL AS verified, login_disabled_at IS NOT NULL AS disabled
         FROM users WHERE id = $1`,
      [pending],
    )
    expect(row.rows).toEqual([{ verified: true, disabled: true }])
    expect(await links()).toBe(0)
  })

  it('waits for a signup retry in flight, then removes the link it minted', async () => {
    // The REAL retry, parked before commit: users row written, link minted.
    const retrying = holdOpen(pending, (tx) => tx.execute(retry('H0', 'H1')))
    expect((await retrying.ready).rows).toEqual([{ retried: true }])

    const disabling = track(disableLogin(pending))
    await waitForLockWait({ locktype: 'advisory', blockedBy: retrying.pid })
    await assertPending(disabling, 'disableLogin')

    await retrying.commit()
    expect(await disabling).toBe(true)
    expect(await currentHash(pending)).toBe('H1')
    expect(await links()).toBe(0)
  })

  it('makes a signup retry wait, and then refuses it: no password change, no link', async () => {
    // disableLogin's own writes, parked before commit, under its three locks.
    const disabling = holdOpen(pending, async (tx) => {
      await lockAccountLifecycle(tx, pending)
      await lockPasswordReset(tx, pending)
      await lockEmailVerification(tx, pending)
      await tx.execute(sql`UPDATE users SET login_disabled_at = now() WHERE id = ${pending}`)
    })
    await disabling.ready
    // A retry whose caller read the flag before the disable: it runs anyway.
    const retrying = run(getAdminDb().execute<{ retried: boolean }>(retry('H0', 'H1')))
    await waitForLockWait({ locktype: 'advisory', blockedBy: disabling.pid })
    await disabling.commit()

    expect((await retrying).rows).toEqual([{ retried: false }])
    expect(await currentHash(pending)).toBe('H0')
    expect(await links()).toBe(0)
  })

  it('makes a session mint wait for a disable in flight, and then refuses it (issue #529)', async () => {
    const disabling = holdOpen(pending, async (tx) => {
      await lockAccountLifecycle(tx, pending)
      await lockPasswordReset(tx, pending)
      await lockEmailVerification(tx, pending)
      await tx.execute(sql`UPDATE users SET login_disabled_at = now() WHERE id = ${pending}`)
    })
    await disabling.ready
    // A sign-in whose password check passed before the disable.
    const minting = track(insertSession(pending, hash(randomUUID()), inAnHour()))
    await waitForLockWait({ locktype: 'advisory', blockedBy: disabling.pid })
    await assertPending(minting, 'insertSession')
    await disabling.commit()

    await expect(minting).rejects.toThrow('login_disabled')
    const sessions = await ownerPool.query('SELECT 1 FROM user_sessions WHERE user_id = $1', [
      pending,
    ])
    expect(sessions.rowCount).toBe(0)
  })

  it('makes a link mint wait for a disable in flight, and then refuses it', async () => {
    const disabling = holdOpen(pending, async (tx) => {
      await lockAccountLifecycle(tx, pending)
      await lockPasswordReset(tx, pending)
      await lockEmailVerification(tx, pending)
      await tx.execute(sql`UPDATE users SET login_disabled_at = now() WHERE id = ${pending}`)
    })
    await disabling.ready
    const minting = track(insertEmailVerificationToken(pending, link()))
    await waitForLockWait({ locktype: 'advisory', blockedBy: disabling.pid })
    await assertPending(minting, 'insertEmailVerificationToken')
    await disabling.commit()

    await expect(minting).rejects.toThrow('login_disabled')
    expect(await links()).toBe(0)
    // Allowed again once the flag is cleared.
    await ownerPool.query('UPDATE users SET login_disabled_at = NULL WHERE id = $1', [pending])
    await insertEmailVerificationToken(pending, link())
    expect(await links()).toBe(1)
  })

  it('refuses a signup retry on a disabled account, and still retries after re-enabling', async () => {
    expect(await disableLogin(pending)).toBe(true)
    const refused = await getAdminDb().execute<{ retried: boolean }>(retry('H0', 'H1'))
    expect(refused.rows).toEqual([{ retried: false }])
    expect(await currentHash(pending)).toBe('H0')
    expect(await links()).toBe(0)

    expect(await enableLogin(pending)).toBe(true)
    const retried = await getAdminDb().execute<{ retried: boolean }>(retry('H0', 'H1'))
    expect(retried.rows).toEqual([{ retried: true }])
    expect(await currentHash(pending)).toBe('H1')
    expect(await links(true)).toBe(1)
  })

  it('removes a leftover link when called on an already disabled account', async () => {
    expect(await disableLogin(pending)).toBe(true)
    // What a race before this fix could leave behind.
    await ownerPool.query(
      `INSERT INTO email_verification_tokens (user_id, token_hash, client_proof_hash, expires_at)
       VALUES ($1, $2, $3, now() + interval '1 hour')`,
      [pending, hash(randomUUID()), hash(randomUUID())],
    )
    expect(await links()).toBe(1)
    const before = await stamp(pending)

    expect(await disableLogin(pending)).toBe(false)
    expect(await links()).toBe(0)
    // Still idempotent: the first timestamp stands and no second audit row.
    expect(await stamp(pending)).toEqual(before)
    const audit = await ownerPool.query(
      "SELECT 1 FROM audit_log WHERE user_id = $1 AND action = 'login.disable'",
      [pending],
    )
    expect(audit.rowCount).toBe(1)
  })

  const erase = () => withTenant(pending, (tx) => eraseAccountData(tx, pending, new Date()))
  const verified = async () =>
    (await ownerPool.query('SELECT email_verified_at FROM users WHERE id = $1', [pending])).rows[0]
      ?.email_verified_at as Date | null
  const verify = (t: ReturnType<typeof link>) =>
    sql`SELECT user_id FROM auth_verify_email(${t.tokenHash}, ${t.clientProofHash})`

  it('makes an erasure wait for a verification in flight on the advisory lock (issue #585)', async () => {
    // Two links: the verification consumes the sibling too, the write that
    // could meet the erasure's delete in the other order.
    const [t, sibling] = [link(), link()]
    await insertEmailVerificationToken(pending, t)
    await insertEmailVerificationToken(pending, sibling)
    const verifying = holdOpen(pending, (tx) => tx.execute(verify(t)))
    expect((await verifying.ready).rows).toEqual([{ user_id: pending }])

    const erasing = track(erase())
    // On the advisory lock, so before it touched a link or `users`.
    await waitForLockWait({ locktype: 'advisory', blockedBy: verifying.pid })
    await assertPending(erasing, 'eraseAccountData')

    await verifying.commit()
    expect(await erasing).toMatchObject({ alreadyErased: false, emailVerificationTokensDeleted: 2 })
    expect(await links()).toBe(0)
    expect(await verified()).toBeNull()
  })

  it('makes an erasure wait for a signup retry in flight, then removes its link', async () => {
    const retrying = holdOpen(pending, (tx) => tx.execute(retry('H0', 'H1')))
    expect((await retrying.ready).rows).toEqual([{ retried: true }])

    const erasing = track(erase())
    await waitForLockWait({ locktype: 'advisory', blockedBy: retrying.pid })
    await assertPending(erasing, 'eraseAccountData')

    await retrying.commit()
    expect(await erasing).toMatchObject({ alreadyErased: false, emailVerificationTokensDeleted: 1 })
    expect(await links()).toBe(0)
    expect(await currentHash(pending)).not.toBe('H1')
  })

  it('makes a verification wait for an erasure in flight, then verifies nothing', async () => {
    const t = link()
    await insertEmailVerificationToken(pending, t)
    const erasing = holdOpen(pending, (tx) => eraseAccountData(tx, pending, new Date()))
    expect(await erasing.ready).toMatchObject({ emailVerificationTokensDeleted: 1 })

    // The resolver reads the link before the erasure commits, then waits on
    // the advisory lock rather than on the link row the erasure deleted.
    const verifying = run(getAdminDb().execute(verify(t)))
    await waitForLockWait({ locktype: 'advisory', blockedBy: erasing.pid })
    await erasing.commit()
    expect((await verifying).rows).toEqual([])
    expect(await verified()).toBeNull()
  })
})
