// SPDX-License-Identifier: Apache-2.0
// account_grants (issue #639, migration 0058): which other accounts a login may
// authorize a connector for. The runtime role (app_user) holds no privilege on
// the table, so the four SECURITY DEFINER functions are its whole surface; this
// suite calls them as that role, unbound and bound to a tenant.
import { randomUUID } from 'node:crypto'
import type pg from 'pg'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { closeDb, eraseAccountData, withTenant } from '../../src/index.js'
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

  it('withdraw then grant in one transaction takes the users locks first', async () => {
    await grant(login, account, 'Acme')
    const moved = await asRuntime(async (conn) => {
      await conn.query('SELECT auth_withdraw_account($1, $2)', [login, account])
      const locks = await conn.query<{ n: string }>(
        `SELECT count(*) AS n FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
         WHERE l.pid = pg_backend_pid() AND c.relname = 'users' AND l.mode = 'RowShareLock'`,
      )
      await conn.query('SELECT auth_grant_account($1, $2, $3)', [other, account, 'Moved'])
      return Number(locks.rows[0]?.n)
    })
    expect(moved).toBeGreaterThan(0)
    expect(await list(other)).toEqual([{ account_user_id: account, label: 'Moved' }])
    expect(await list(login)).toEqual([])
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
