// SPDX-License-Identifier: Apache-2.0
// account_grants (issue #639, migration 0058): which other accounts a login may
// authorize a connector for. The runtime role (app_user) holds no privilege on
// the table, so the five SECURITY DEFINER functions are its whole surface (the
// fifth, migration 0062, lists an account's logins for issue #653); this
// suite calls them as that role, unbound and bound to a tenant.
import { randomUUID } from 'node:crypto'
import type pg from 'pg'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  AccountGrantRefusedError,
  closeDb,
  eraseAccountData,
  grantAccount,
  listAccountGrants,
  readUserDataExport,
  withdrawAccount,
  withTenant,
} from '../../src/index.js'
import {
  assertPending,
  holdOpen,
  ROW_LOCK,
  releaseHeld,
  track,
  waitForLockWait,
} from './concurrency.js'
import { closePools, ownerPool, runtimePool, seedUser } from './helpers.js'

let login: string
let account: string
let other: string

/** A user with a verified email, as a deployment's accounts are. */
async function verifiedUser(tag: string): Promise<string> {
  const id = await seedUser(`${tag}-${randomUUID()}@grants.example.com`)
  await ownerPool.query('UPDATE users SET email_verified_at = now() WHERE id = $1', [id])
  return id
}

/** Run `fn` on a runtime-role connection, bound to `tenant` when given. */
async function asRuntime<T>(fn: (conn: pg.PoolClient) => Promise<T>, tenant?: string): Promise<T> {
  const conn = await runtimePool.connect()
  try {
    await conn.query('BEGIN')
    if (tenant !== undefined) {
      await conn.query("SELECT set_config('app.user_id', $1, true)", [tenant])
    }
    const result = await fn(conn)
    await conn.query('COMMIT')
    return result
  } catch (error) {
    await conn.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    conn.release()
  }
}

const grant = (l: string | null, a: string | null, label: string | null, tenant?: string) =>
  asRuntime(async (conn) => {
    const r = await conn.query<{ ok: boolean }>('SELECT auth_grant_account($1, $2, $3) AS ok', [
      l,
      a,
      label,
    ])
    return r.rows[0]?.ok
  }, tenant)

const withdraw = (l: string, a: string, tenant?: string) =>
  asRuntime(async (conn) => {
    const r = await conn.query<{ ok: boolean }>('SELECT auth_withdraw_account($1, $2) AS ok', [
      l,
      a,
    ])
    return r.rows[0]?.ok
  }, tenant)

const list = (l: string, tenant?: string) =>
  asRuntime(async (conn) => {
    const r = await conn.query<{ account_user_id: string; label: string }>(
      'SELECT account_user_id, label FROM auth_list_account_grants($1)',
      [l],
    )
    return r.rows
  }, tenant)

async function rowCount(): Promise<number> {
  const r = await ownerPool.query<{ n: string }>(
    'SELECT count(*) AS n FROM account_grants WHERE login_user_id = ANY($1) OR account_user_id = ANY($1)',
    [[login, account, other]],
  )
  return Number(r.rows[0]?.n)
}

beforeEach(async () => {
  login = await verifiedUser('login')
  account = await verifiedUser('account')
  other = await verifiedUser('other')
})

afterEach(releaseHeld)

afterAll(async () => {
  await closeDb()
  await closePools()
})

describe('account_grants through its functions (runtime role)', () => {
  it('lists a granted account with its label, for that login only', async () => {
    expect(await grant(login, account, 'Acme')).toBe(true)
    expect(await list(login)).toEqual([{ account_user_id: account, label: 'Acme' }])
    expect(await list(account)).toEqual([])
    expect(await list(other)).toEqual([])
  })

  it('replaces the label of an existing grant and reports it was not new', async () => {
    await grant(login, account, 'Acme')
    expect(await grant(login, account, 'Acme Ltd')).toBe(false)
    expect(await list(login)).toEqual([{ account_user_id: account, label: 'Acme Ltd' }])
    expect(await rowCount()).toBe(1)
  })

  it('leaves out an account whose email is not verified', async () => {
    await grant(login, account, 'Acme')
    await ownerPool.query('UPDATE users SET email_verified_at = NULL WHERE id = $1', [account])
    expect(await list(login)).toEqual([])
  })

  it('leaves out an erased account, by either tombstone mark', async () => {
    await grant(login, account, 'Acme')
    await grant(login, other, 'Other')
    await ownerPool.query('UPDATE users SET email = $2 WHERE id = $1', [
      account,
      `deleted-${account}@deleted.invalid`,
    ])
    await ownerPool.query("UPDATE users SET password_hash = '!erased' WHERE id = $1", [other])
    expect(await list(login)).toEqual([])
  })

  it('refuses a self-grant, a NULL argument, an unknown id and an erased user', async () => {
    await expect(grant(login, login, 'Self')).rejects.toMatchObject({ code: '23514' })
    await expect(grant(null, account, 'Acme')).rejects.toMatchObject({ code: '22004' })
    await expect(grant(login, null, 'Acme')).rejects.toMatchObject({ code: '22004' })
    await expect(grant(login, account, null)).rejects.toMatchObject({ code: '22004' })
    await expect(grant(login, randomUUID(), 'Ghost')).rejects.toMatchObject({ code: '23503' })
    await ownerPool.query("UPDATE users SET password_hash = '!erased' WHERE id = $1", [account])
    await expect(grant(login, account, 'Acme')).rejects.toMatchObject({ code: '23503' })
    expect(await rowCount()).toBe(0)
  })

  it('refuses an empty, blank or over-long label and writes nothing', async () => {
    await expect(grant(login, account, '')).rejects.toMatchObject({ code: '23514' })
    await expect(grant(login, account, ' \t\n ')).rejects.toMatchObject({ code: '23514' })
    await expect(grant(login, account, 'x'.repeat(121))).rejects.toMatchObject({ code: '23514' })
    expect(await grant(login, account, 'x'.repeat(120))).toBe(true)
    expect(await rowCount()).toBe(1)
  })

  it('withdraws a grant once, and reports none on the second call', async () => {
    await grant(login, account, 'Acme')
    expect(await withdraw(login, account)).toBe(true)
    expect(await withdraw(login, account)).toBe(false)
    expect(await list(login)).toEqual([])
  })

  it('lets no tenant-bound transaction grant or withdraw', async () => {
    for (const tenant of [login, account, other]) {
      await expect(grant(login, account, 'Acme', tenant)).rejects.toMatchObject({ code: '42501' })
    }
    await grant(login, account, 'Acme')
    for (const tenant of [login, account, other]) {
      await expect(withdraw(login, account, tenant)).rejects.toMatchObject({ code: '42501' })
    }
    expect(await rowCount()).toBe(1)
  })

  it('lists for an unbound caller and for the login itself, never for another tenant', async () => {
    await grant(login, account, 'Acme')
    expect(await list(login, login)).toHaveLength(1)
    await expect(list(login, account)).rejects.toMatchObject({ code: '42501' })
    await expect(list(login, other)).rejects.toMatchObject({ code: '42501' })
  })

  it('removes the rows when either user row is deleted', async () => {
    await grant(login, account, 'Acme')
    await grant(other, login, 'Back')
    await ownerPool.query('DELETE FROM users WHERE id = $1', [login])
    expect(await rowCount()).toBe(0)
  })

  it("drops an erased user's grants in both directions, and only once it is erased", async () => {
    await grant(login, account, 'Acme')
    await grant(other, login, 'Back')
    await grant(other, account, 'Kept')
    const drop = (tenant?: string) =>
      asRuntime(async (conn) => {
        const r = await conn.query<{ n: number }>('SELECT auth_drop_account_grants($1) AS n', [
          login,
        ])
        return r.rows[0]?.n
      }, tenant)
    await expect(drop()).rejects.toMatchObject({ code: '42501' })
    await ownerPool.query("UPDATE users SET password_hash = '!erased' WHERE id = $1", [login])
    await expect(drop(other)).rejects.toMatchObject({ code: '42501' })
    expect(await drop(login)).toBe(2)
    expect(await drop()).toBe(0)
    expect(await list(other)).toEqual([{ account_user_id: account, label: 'Kept' }])
  })

  it('account erasure removes the grants of the erased user, as login and as account', async () => {
    await grant(login, account, 'Acme')
    await grant(other, login, 'Back')
    await grant(other, account, 'Kept')
    await withTenant(login, (tx) => eraseAccountData(tx, login, new Date()))
    expect(await rowCount()).toBe(1)
    expect(await list(other)).toEqual([{ account_user_id: account, label: 'Kept' }])
    // A second run short-circuits on the tombstone and still leaves the rest.
    await withTenant(login, (tx) => eraseAccountData(tx, login, new Date()))
    expect(await rowCount()).toBe(1)
  })

  it('withdraw holds both users rows before it deletes, so an erasure waits for it', async () => {
    await grant(login, account, 'Acme')
    await asRuntime(async (conn) => {
      await conn.query('SELECT auth_withdraw_account($1, $2)', [login, account])
      // What an erasure's UPDATE of users.email needs, asked for without waiting.
      for (const id of [login, account]) {
        await expect(
          ownerPool.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE NOWAIT', [id]),
        ).rejects.toMatchObject({ code: '55P03' })
      }
      // The grant of the same account to another login then needs no new users
      // lock on it: the transaction cannot be left waiting behind that erasure.
      await conn.query('SELECT auth_grant_account($1, $2, $3)', [other, account, 'Moved'])
    })
    expect(await list(other)).toEqual([{ account_user_id: account, label: 'Moved' }])
    expect(await list(login)).toEqual([])
  })

  it('an erasure waits behind an open grant, then removes the row it committed', async () => {
    const holder = await runtimePool.connect()
    try {
      await holder.query('BEGIN')
      const pid = (await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]
        ?.pid as number
      await holder.query('SELECT auth_grant_account($1, $2, $3)', [login, account, 'Acme'])
      const erasure = track(withTenant(account, (tx) => eraseAccountData(tx, account, new Date())))
      await waitForLockWait({ locktype: ROW_LOCK, blockedBy: pid })
      await assertPending(erasure, 'erasure')
      await holder.query('COMMIT')
      await erasure
    } catch (error) {
      await holder.query('ROLLBACK').catch(() => {})
      throw error
    } finally {
      holder.release()
    }
    expect(await rowCount()).toBe(0)
  })

  it('a grant waits behind an open erasure, then is refused by its tombstone', async () => {
    const held = holdOpen(account, (tx) => eraseAccountData(tx, account, new Date()))
    await held.ready
    const racing = track(grant(login, account, 'Acme'))
    await waitForLockWait({ locktype: ROW_LOCK, blockedBy: held.pid })
    await assertPending(racing, 'grant')
    await held.commit()
    await expect(racing).rejects.toMatchObject({ code: '23503' })
    expect(await rowCount()).toBe(0)
  })

  it('gives the runtime role no direct access to the table', async () => {
    await grant(login, account, 'Acme')
    const attempts = [
      'SELECT * FROM account_grants',
      `INSERT INTO account_grants (login_user_id, account_user_id, label) VALUES ('${other}', '${account}', 'x')`,
      "UPDATE account_grants SET label = 'y'",
      'DELETE FROM account_grants',
    ]
    for (const statement of attempts) {
      await expect(asRuntime((conn) => conn.query(statement))).rejects.toMatchObject({
        code: '42501',
      })
      await expect(asRuntime((conn) => conn.query(statement), login)).rejects.toMatchObject({
        code: '42501',
      })
    }
    expect(await rowCount()).toBe(1)
  })
})

describe('the @3ngram/db exports (unbound admin path)', () => {
  it('grants, lists, relabels and withdraws', async () => {
    expect(await grantAccount(login, account, '  Acme  ')).toBe(true)
    expect(await listAccountGrants(login)).toEqual([{ accountUserId: account, label: 'Acme' }])
    expect(await listAccountGrants(account)).toEqual([])
    expect(await listAccountGrants(other)).toEqual([])
    expect(await grantAccount(login, account, 'Acme Ltd')).toBe(false)
    expect(await listAccountGrants(login)).toEqual([{ accountUserId: account, label: 'Acme Ltd' }])
    expect(await withdrawAccount(login, account)).toBe(true)
    expect(await withdrawAccount(login, account)).toBe(false)
    expect(await listAccountGrants(login)).toEqual([])
  })

  it('refuses a label outside the schema before any statement, and bad ids at the database', async () => {
    for (const label of ['', ' \u00a0\t ', 'x'.repeat(121)]) {
      await expect(grantAccount(login, account, label)).rejects.toThrow()
    }
    await expect(grantAccount(login, login, 'Self')).rejects.toMatchObject({
      name: 'AccountGrantRefusedError',
      reason: 'same_user',
    })
    await expect(grantAccount(login, randomUUID(), 'Ghost')).rejects.toBeInstanceOf(
      AccountGrantRefusedError,
    )
    await expect(grantAccount(login, randomUUID(), 'Ghost')).rejects.toMatchObject({
      reason: 'unknown_or_erased',
    })
    expect(await rowCount()).toBe(0)
  })

  it('refuses a grant to an account without a verified email and writes nothing', async () => {
    const unverified = await seedUser(`unverified-${randomUUID()}@grants.example.com`)
    await ownerPool.query('UPDATE users SET email_verified_at = NULL WHERE id = $1', [unverified])
    await expect(grantAccount(login, unverified, 'Acme')).rejects.toMatchObject({
      name: 'AccountGrantRefusedError',
      reason: 'unverified_account',
    })
    const rows = await ownerPool.query('SELECT 1 FROM account_grants WHERE account_user_id = $1', [
      unverified,
    ])
    expect(rows.rowCount).toBe(0)
  })

  it('refuses to relabel a grant once the account is unverified, but withdraws it', async () => {
    await grantAccount(login, account, 'Acme')
    await ownerPool.query('UPDATE users SET email_verified_at = NULL WHERE id = $1', [account])
    await expect(grantAccount(login, account, 'Acme Ltd')).rejects.toMatchObject({
      reason: 'unverified_account',
    })
    const rows = await ownerPool.query(
      'SELECT label FROM account_grants WHERE login_user_id = $1',
      [login],
    )
    expect(rows.rows).toEqual([{ label: 'Acme' }])
    expect(await withdrawAccount(login, account)).toBe(true)
    expect(await rowCount()).toBe(0)
  })

  it('refuses an erased account as unknown_or_erased, though it is unverified too', async () => {
    await withTenant(account, (tx) => eraseAccountData(tx, account, new Date()))
    await expect(grantAccount(login, account, 'Acme')).rejects.toMatchObject({
      reason: 'unknown_or_erased',
    })
    expect(await rowCount()).toBe(0)
  })

  it('lists only live accounts with a verified email', async () => {
    await grantAccount(login, account, 'Acme')
    await grantAccount(login, other, 'Other')
    await ownerPool.query('UPDATE users SET email_verified_at = NULL WHERE id = $1', [other])
    expect(await listAccountGrants(login)).toEqual([{ accountUserId: account, label: 'Acme' }])
    await withTenant(account, (tx) => eraseAccountData(tx, account, new Date()))
    expect(await listAccountGrants(login)).toEqual([])
  })
})

describe('the logins of an account (issue #653)', () => {
  const logins = (a: string, tenant?: string) =>
    asRuntime(async (conn) => {
      const r = await conn.query<{ login_user_id: string; label: string }>(
        'SELECT login_user_id, label FROM auth_list_account_logins($1)',
        [a],
      )
      return r.rows
    }, tenant)
  const exported = (uid: string) => withTenant(uid, (tx) => readUserDataExport(tx, uid))

  it('exports every login in grant order, unverified included, until withdrawn', async () => {
    // The first grant goes to the LATER id, so ordering by id alone fails.
    const [lowId, highId] = [login, other].sort() as [string, string]
    await grant(highId, account, 'First')
    await grant(lowId, account, 'Second')
    await ownerPool.query('UPDATE users SET email_verified_at = NULL WHERE id = $1', [lowId])
    expect((await exported(account))?.accountLogins).toEqual([
      { loginUserId: highId, label: 'First' },
      { loginUserId: lowId, label: 'Second' },
    ])
    // The login's own archive keeps its direction and gains nothing about others.
    expect(await exported(highId)).toMatchObject({
      accountGrants: [{ accountUserId: account, label: 'First' }],
      accountLogins: [],
    })
    await withdraw(highId, account)
    expect((await exported(account))?.accountLogins).toEqual([
      { loginUserId: lowId, label: 'Second' },
    ])
  })

  it('leaves out an erased login, by either tombstone mark', async () => {
    await grant(login, account, 'First')
    await grant(other, account, 'Second')
    await ownerPool.query('UPDATE users SET email = $2 WHERE id = $1', [
      login,
      `deleted-${login}@deleted.invalid`,
    ])
    await ownerPool.query("UPDATE users SET password_hash = '!erased' WHERE id = $1", [other])
    expect(await logins(account, account)).toEqual([])
  })

  it('refuses a caller unbound or bound to another account, and a NULL account', async () => {
    await grant(login, account, 'Acme')
    for (const tenant of [undefined, login, other]) {
      await expect(logins(account, tenant)).rejects.toMatchObject({ code: '42501' })
    }
    await expect(logins(null as unknown as string, account)).rejects.toMatchObject({
      code: '22004',
    })
    await expect(
      asRuntime((conn) => conn.query('SELECT * FROM account_grants'), account),
    ).rejects.toMatchObject({ code: '42501' })
  })
})
