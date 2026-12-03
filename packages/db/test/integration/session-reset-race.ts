// SPDX-License-Identifier: Apache-2.0
// A password sign-in cannot keep a session across a reset or a password
// change it raced (issue #575). The sign-in verified the OLD password; the
// session insert reads the users row FOR SHARE and compares the hash, so the
// password operation either waits for the insert and then revokes the new
// session with the rest, or has committed and the insert mints nothing.
// Runtime role (app_user, NOBYPASSRLS).
import { createHash, randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { insertPasswordResetToken, resetPasswordAtomic } from '../../src/auth-reset-tokens.js'
import { insertSession, rotatePasswordAndRevokeOthers } from '../../src/auth-sessions.js'
import { CredentialChangedError, LoginDisabledError } from '../../src/credential-guard.js'
import {
  assertPending,
  holdOpen,
  ROW_LOCK,
  releaseHeld,
  track,
  waitForLockWait,
} from './concurrency.js'
import { ownerPool, seedUser } from './helpers.js'

let user: string
let bystander: string

const hour = () => new Date(Date.now() + 3_600_000)
const sessionHash = () => `session-${randomUUID()}`

async function passwordHash(userId: string): Promise<string> {
  const rows = await ownerPool.query<{ password_hash: string }>(
    'SELECT password_hash FROM users WHERE id = $1',
    [userId],
  )
  return rows.rows[0]?.password_hash as string
}

async function sessions(userId: string): Promise<string[]> {
  const rows = await ownerPool.query<{ token_hash: string }>(
    'SELECT token_hash FROM user_sessions WHERE user_id = $1 ORDER BY token_hash',
    [userId],
  )
  return rows.rows.map((r) => r.token_hash)
}

async function resetLink(userId: string): Promise<string> {
  const hash = createHash('sha256').update(randomUUID()).digest('hex')
  await insertPasswordResetToken(userId, { tokenHash: hash, expiresAt: hour() })
  return hash
}

/**
 * Run `operation` (a reset or a password change) and park it at its session
 * delete: by then it has written the users row and holds it. An existing
 * session, locked by the holder, is what it stops on.
 */
async function parkedAfterPasswordWrite(userId: string, operation: () => Promise<unknown>) {
  const existing = sessionHash()
  await insertSession(userId, existing, hour())
  const holder = holdOpen(userId, (tx) =>
    tx.execute(sql`SELECT 1 FROM user_sessions WHERE token_hash = ${existing} FOR UPDATE`),
  )
  await holder.ready
  const running = track(operation())
  const [pid] = await waitForLockWait({ locktype: ROW_LOCK, blockedBy: holder.pid })
  if (pid === undefined) throw new Error('the password operation did not park on the session')
  return { holder, running, pid }
}

/** Registers the suite; the calling test file owns the pools. */
export function describeSessionResetRace(): void {
  describe('a password sign-in session against a password operation (issue #575)', () => {
    beforeAll(async () => {
      user = await seedUser(`session-race-${randomUUID()}@test.local`)
      bystander = await seedUser(`session-race-other-${randomUUID()}@test.local`)
    })

    afterEach(async () => {
      await releaseHeld()
      await ownerPool.query('DELETE FROM user_sessions WHERE user_id = ANY($1)', [
        [user, bystander],
      ])
      await ownerPool.query('DELETE FROM password_reset_tokens WHERE user_id = $1', [user])
      await ownerPool.query('UPDATE users SET login_disabled_at = NULL WHERE id = $1', [user])
    })

    afterAll(async () => {
      await ownerPool.query('DELETE FROM users WHERE id = ANY($1)', [[user, bystander]])
    })

    it('mints a session while the verified hash is still the stored one', async () => {
      const hash = sessionHash()
      await insertSession(user, hash, hour(), {
        userId: user,
        passwordHash: await passwordHash(user),
      })
      expect(await sessions(user)).toEqual([hash])
    })

    it('mints nothing once the password has moved', async () => {
      const verified = { userId: user, passwordHash: await passwordHash(user) }
      expect(await resetPasswordAtomic(await resetLink(user), `new-${randomUUID()}`)).toBe(user)
      await expect(insertSession(user, sessionHash(), hour(), verified)).rejects.toBeInstanceOf(
        CredentialChangedError,
      )
      expect(await sessions(user)).toEqual([])
      // Without a verified login (email verification) nothing is compared.
      const link = sessionHash()
      await insertSession(user, link, hour())
      expect(await sessions(user)).toEqual([link])
    })

    it('refuses a verified login for another user before any statement runs', async () => {
      const other = { userId: bystander, passwordHash: await passwordHash(user) }
      await expect(insertSession(user, sessionHash(), hour(), other)).rejects.toBeInstanceOf(
        TypeError,
      )
      expect(await sessions(user)).toEqual([])
    })

    it('still refuses a disabled sign-in, with or without a verified login', async () => {
      const verified = { userId: user, passwordHash: await passwordHash(user) }
      await ownerPool.query('UPDATE users SET login_disabled_at = now() WHERE id = $1', [user])
      await expect(insertSession(user, sessionHash(), hour(), verified)).rejects.toBeInstanceOf(
        LoginDisabledError,
      )
      await expect(insertSession(user, sessionHash(), hour())).rejects.toBeInstanceOf(
        LoginDisabledError,
      )
      expect(await sessions(user)).toEqual([])
    })

    for (const [label, operation] of [
      ['a reset', async (old: string) => resetPasswordAtomic(await resetLink(user), `new-${old}`)],
      [
        'a password change',
        (old: string) => rotatePasswordAndRevokeOthers(user, old, `new-${randomUUID()}`),
      ],
    ] as const) {
      it(`refuses a sign-in that verified the old password while ${label} was running`, async () => {
        const verified = { userId: user, passwordHash: await passwordHash(user) }
        const parked = await parkedAfterPasswordWrite(user, () => operation(verified.passwordHash))
        const hash = sessionHash()
        const minting = track(insertSession(user, hash, hour(), verified))
        await waitForLockWait({ locktype: ROW_LOCK, blockedBy: parked.pid })
        await assertPending(minting, 'session insert waits for the password operation')
        await parked.holder.commit()
        await parked.running
        await expect(minting).rejects.toBeInstanceOf(CredentialChangedError)
        expect(await sessions(user)).toEqual([])
        expect(await passwordHash(user)).not.toBe(verified.passwordHash)
      })

      it(`makes ${label} wait for a sign-in in flight, then revokes its session`, async () => {
        const verified = { userId: user, passwordHash: await passwordHash(user) }
        const pending = label === 'a reset' ? await resetLink(user) : undefined
        // A password change keeps the session that asked for it, as in production.
        const kept = sessionHash()
        if (pending === undefined) await insertSession(user, kept, hour())
        // Park the insert on its unique token hash: an uncommitted row with the
        // same hash. By then the insert has read the users row FOR SHARE with
        // the still-current hash, and holds it.
        const hash = sessionHash()
        const holder = holdOpen(bystander, (tx) =>
          tx.execute(
            sql`INSERT INTO user_sessions (user_id, token_hash, expires_at)
              VALUES (${bystander}, ${hash}, ${hour().toISOString()})`,
          ),
        )
        await holder.ready
        const minting = track(insertSession(user, hash, hour(), verified))
        const [mintPid] = await waitForLockWait({ locktype: ROW_LOCK, blockedBy: holder.pid })
        // The password operation stops on the users row the insert holds.
        const running = track(
          pending === undefined
            ? rotatePasswordAndRevokeOthers(
                user,
                verified.passwordHash,
                `new-${randomUUID()}`,
                kept,
              )
            : resetPasswordAtomic(pending, `new-${randomUUID()}`),
        )
        await waitForLockWait({ locktype: ROW_LOCK, blockedBy: mintPid })
        await assertPending(running, 'the password operation waits for the session insert')

        await holder.rollback()
        // The sign-in was first, with a password that was current: it succeeds.
        await minting
        // The password operation then sees the committed session and revokes it;
        // only the session a password change was asked to keep is left.
        expect(await running).toBe(pending === undefined ? true : user)
        expect(await sessions(user)).toEqual(pending === undefined ? [kept] : [])
        expect(await passwordHash(user)).not.toBe(verified.passwordHash)
      })
    }
  })
}
