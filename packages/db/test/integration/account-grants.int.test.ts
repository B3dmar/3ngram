// SPDX-License-Identifier: Apache-2.0
// account_grants (issue #639, migration 0058): which other accounts a login may
// authorize a connector for. No runtime or operator role holds a privilege on
// the table. The runtime role (app_user) lists, drops and exports; only a member
// of app_operator grants and withdraws (issue #653). This suite calls each
// function as its role, unbound and bound to a tenant.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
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
import { runMigrations } from '../../src/migrate.js'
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

const OPERATOR_LOGIN = 'test_operator_login'
const runtimeUrl = process.env.DATABASE_URL as string
const operatorUrl = Object.assign(new URL(runtimeUrl), {
  username: OPERATOR_LOGIN,
  password: OPERATOR_LOGIN,
}).toString()
const operatorPool = new pg.Pool({ connectionString: operatorUrl })

/** Run a @3ngram/db export as an operator process would: its own DATABASE_URL. */
async function asOperatorProcess<T>(fn: () => Promise<T>): Promise<T> {
  await closeDb()
  process.env.DATABASE_URL = operatorUrl
  try {
    return await fn()
  } finally {
    await closeDb()
    process.env.DATABASE_URL = runtimeUrl
  }
}
const grantAsOperator = (l: string, a: string, label: string) =>
  asOperatorProcess(() => grantAccount(l, a, label))
const withdrawAsOperator = (l: string, a: string) => asOperatorProcess(() => withdrawAccount(l, a))

/** A user with a verified email, as a deployment's accounts are. */
async function verifiedUser(tag: string): Promise<string> {
  const id = await seedUser(`${tag}-${randomUUID()}@grants.example.com`)
  await ownerPool.query('UPDATE users SET email_verified_at = now() WHERE id = $1', [id])
  return id
}

/** Run `fn` on a runtime-role connection, bound to `tenant` when given. */
async function asRuntime<T>(
  fn: (conn: pg.PoolClient) => Promise<T>,
  tenant?: string,
  pool: pg.Pool = runtimePool,
): Promise<T> {
  const conn = await pool.connect()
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
  asRuntime(
    async (conn) => {
      const r = await conn.query<{ ok: boolean }>('SELECT auth_grant_account($1, $2, $3) AS ok', [
        l,
        a,
        label,
      ])
      return r.rows[0]?.ok
    },
    tenant,
    operatorPool,
  )

const withdraw = (l: string, a: string, tenant?: string) =>
  asRuntime(
    async (conn) => {
      const r = await conn.query<{ ok: boolean }>('SELECT auth_withdraw_account($1, $2) AS ok', [
        l,
        a,
      ])
      return r.rows[0]?.ok
    },
    tenant,
    operatorPool,
  )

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

beforeAll(async () => {
  await ownerPool.query(`DROP ROLE IF EXISTS ${OPERATOR_LOGIN}`)
  await ownerPool.query(
    `CREATE ROLE ${OPERATOR_LOGIN} LOGIN PASSWORD '${OPERATOR_LOGIN}' IN ROLE app_operator`,
  )
})

afterEach(releaseHeld)

afterAll(async () => {
  await closeDb()
  await operatorPool.end()
  await ownerPool.query(`DROP ROLE ${OPERATOR_LOGIN}`)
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
    await asRuntime(
      async (conn) => {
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
      },
      undefined,
      operatorPool,
    )
    expect(await list(other)).toEqual([{ account_user_id: account, label: 'Moved' }])
    expect(await list(login)).toEqual([])
  })

  it('an erasure waits behind an open grant, then removes the row it committed', async () => {
    const holder = await operatorPool.connect()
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

describe('the @3ngram/db exports (operator login)', () => {
  it('grants, lists, relabels and withdraws', async () => {
    expect(await grantAsOperator(login, account, '  Acme  ')).toBe(true)
    expect(await listAccountGrants(login)).toEqual([{ accountUserId: account, label: 'Acme' }])
    expect(await listAccountGrants(account)).toEqual([])
    expect(await listAccountGrants(other)).toEqual([])
    expect(await grantAsOperator(login, account, 'Acme Ltd')).toBe(false)
    expect(await listAccountGrants(login)).toEqual([{ accountUserId: account, label: 'Acme Ltd' }])
    expect(await withdrawAsOperator(login, account)).toBe(true)
    expect(await withdrawAsOperator(login, account)).toBe(false)
    expect(await listAccountGrants(login)).toEqual([])
  })

  it('refuses a label outside the schema before any statement, and bad ids at the database', async () => {
    for (const label of ['', ' \u00a0\t ', 'x'.repeat(121)]) {
      await expect(grantAsOperator(login, account, label)).rejects.toThrow()
    }
    await expect(grantAsOperator(login, login, 'Self')).rejects.toMatchObject({
      name: 'AccountGrantRefusedError',
      reason: 'same_user',
    })
    await expect(grantAsOperator(login, randomUUID(), 'Ghost')).rejects.toBeInstanceOf(
      AccountGrantRefusedError,
    )
    await expect(grantAsOperator(login, randomUUID(), 'Ghost')).rejects.toMatchObject({
      reason: 'unknown_or_erased',
    })
    expect(await rowCount()).toBe(0)
  })

  it('refuses a grant to an account without a verified email and writes nothing', async () => {
    const unverified = await seedUser(`unverified-${randomUUID()}@grants.example.com`)
    await ownerPool.query('UPDATE users SET email_verified_at = NULL WHERE id = $1', [unverified])
    await expect(grantAsOperator(login, unverified, 'Acme')).rejects.toMatchObject({
      name: 'AccountGrantRefusedError',
      reason: 'unverified_account',
    })
    const rows = await ownerPool.query('SELECT 1 FROM account_grants WHERE account_user_id = $1', [
      unverified,
    ])
    expect(rows.rowCount).toBe(0)
  })

  it('refuses to relabel a grant once the account is unverified, but withdraws it', async () => {
    await grantAsOperator(login, account, 'Acme')
    await ownerPool.query('UPDATE users SET email_verified_at = NULL WHERE id = $1', [account])
    await expect(grantAsOperator(login, account, 'Acme Ltd')).rejects.toMatchObject({
      reason: 'unverified_account',
    })
    const rows = await ownerPool.query(
      'SELECT label FROM account_grants WHERE login_user_id = $1',
      [login],
    )
    expect(rows.rows).toEqual([{ label: 'Acme' }])
    expect(await withdrawAsOperator(login, account)).toBe(true)
    expect(await rowCount()).toBe(0)
  })

  it('refuses an erased account as unknown_or_erased, though it is unverified too', async () => {
    await withTenant(account, (tx) => eraseAccountData(tx, account, new Date()))
    await expect(grantAsOperator(login, account, 'Acme')).rejects.toMatchObject({
      reason: 'unknown_or_erased',
    })
    expect(await rowCount()).toBe(0)
  })

  it('lists only live accounts with a verified email', async () => {
    await grantAsOperator(login, account, 'Acme')
    await grantAsOperator(login, other, 'Other')
    await ownerPool.query('UPDATE users SET email_verified_at = NULL WHERE id = $1', [other])
    expect(await listAccountGrants(login)).toEqual([{ accountUserId: account, label: 'Acme' }])
    await withTenant(account, (tx) => eraseAccountData(tx, account, new Date()))
    expect(await listAccountGrants(login)).toEqual([])
  })
})

describe('the operator role (issue #653)', () => {
  const denied = { code: '42501' }
  const canExecute = (role: string) => canExecuteOn(ownerPool, role)
  const canExecuteOn = async (db: pg.Pool | pg.PoolClient, role: string) => {
    const r = await db.query<{ ok: boolean }>(
      `SELECT has_function_privilege($1, 'auth_grant_account(uuid,uuid,text)', 'EXECUTE')
           OR has_function_privilege($1, 'auth_withdraw_account(uuid,uuid)', 'EXECUTE') AS ok`,
      [role],
    )
    return r.rows[0]?.ok
  }
  const provisionSql = readFileSync(new URL('../../provision-roles.sql', import.meta.url), 'utf8')

  it('refuses the runtime role both functions, and says why through the exports', async () => {
    await expect(
      runtimePool.query('SELECT auth_grant_account($1, $2, $3)', [login, account, 'x']),
    ).rejects.toMatchObject(denied)
    await expect(
      runtimePool.query('SELECT auth_withdraw_account($1, $2)', [login, account]),
    ).rejects.toMatchObject(denied)
    await expect(grantAccount(login, account, 'Acme')).rejects.toThrow('member of app_operator')
    await expect(withdrawAccount(login, account)).rejects.toThrow('member of app_operator')
    expect(await rowCount()).toBe(0)
  })

  it('takes EXECUTE back from a database provisioned earlier, and stays idempotent', async () => {
    await ownerPool.query(
      'GRANT EXECUTE ON FUNCTION auth_grant_account(uuid, uuid, text), auth_withdraw_account(uuid, uuid) TO app_user',
    )
    expect(await canExecute('app_user')).toBe(true)
    await runMigrations()
    await runMigrations()
    expect(await canExecute('app_user')).toBe(false)
    expect(await canExecute('app_operator')).toBe(true)
  })

  it('gives the operator login no table and no other definer function', async () => {
    for (const table of ['users', 'account_grants', 'memories']) {
      await expect(operatorPool.query(`SELECT 1 FROM ${table}`)).rejects.toMatchObject(denied)
    }
    await expect(
      operatorPool.query('SELECT * FROM auth_list_account_logins($1)', [account]),
    ).rejects.toMatchObject(denied)
    const definer = await operatorPool.query<{ proname: string }>(
      `SELECT proname FROM pg_proc WHERE prosecdef AND pronamespace = 'public'::regnamespace
         AND has_function_privilege(oid, 'EXECUTE') ORDER BY proname`,
    )
    expect(definer.rows.map((r) => r.proname)).toEqual([
      'auth_grant_account',
      'auth_withdraw_account',
    ])
  })

  it('lets a login in both roles list and withdraw, without widening the runtime role', async () => {
    await ownerPool.query(`GRANT app_user TO ${OPERATOR_LOGIN}`)
    try {
      await asOperatorProcess(async () => {
        await grantAccount(login, account, 'Acme')
        expect(await listAccountGrants(login)).toHaveLength(1)
        expect(await withdrawAccount(login, account)).toBe(true)
      })
      expect(await canExecute('app_user')).toBe(false)
    } finally {
      await ownerPool.query(`REVOKE app_user FROM ${OPERATOR_LOGIN}`)
    }
  })

  it('refuses an unverified account inside the function, for a direct SQL call', async () => {
    await ownerPool.query('UPDATE users SET email_verified_at = NULL WHERE id = $1', [account])
    await expect(grant(login, account, 'Acme')).rejects.toMatchObject({ code: 'NG001' })
    expect(await rowCount()).toBe(0)
  })

  /** Run the provisioning file and return the notices and warnings it raised. */
  async function provisionNotices(conn: pg.PoolClient): Promise<string> {
    const messages: string[] = []
    const listen = (notice: { message?: string | undefined }) => {
      messages.push(notice.message ?? '')
    }
    conn.on('notice', listen)
    try {
      await conn.query(provisionSql)
    } finally {
      conn.off('notice', listen)
    }
    return messages.join('\n')
  }

  /** Provision inside a transaction that is rolled back, after `setup`. */
  async function provisionAfter(setup: string, check: (conn: pg.PoolClient) => Promise<void>) {
    const conn = await ownerPool.connect()
    try {
      await conn.query(`BEGIN; ${setup}`)
      await check(conn)
    } finally {
      await conn.query('ROLLBACK')
      conn.release()
    }
  }

  it.each(['INHERIT TRUE', 'INHERIT FALSE, SET TRUE', 'ADMIN TRUE, INHERIT FALSE, SET FALSE'])(
    'fails provisioning while the runtime role is a member WITH %s',
    async (options) => {
      await provisionAfter(`GRANT app_operator TO app_user WITH ${options}`, async (conn) => {
        await expect(conn.query(provisionSql)).rejects.toThrow('can still grant or withdraw')
      })
    },
  )

  it.each(['LOGIN', 'SUPERUSER', 'CREATEDB', 'CREATEROLE', 'BYPASSRLS'])(
    'gives an existing app_operator with %s no account function, and says so',
    async (attribute) => {
      await provisionAfter(`ALTER ROLE app_operator ${attribute}`, async (conn) => {
        expect(await provisionNotices(conn)).toContain('was not given the account functions')
        // A superuser passes every privilege check, so read the grants themselves.
        const acl = await conn.query(`
          SELECT 1 FROM pg_proc p, LATERAL aclexplode(p.proacl) a
          WHERE p.proname IN ('auth_grant_account', 'auth_withdraw_account')
            AND a.grantee = 'app_operator'::regrole`)
        expect(acl.rowCount).toBe(0)
      })
    },
  )

  it('names the members of app_operator, who can grant accounts', async () => {
    await provisionAfter('SELECT 1', async (conn) => {
      expect(await provisionNotices(conn)).toContain(
        `can grant and withdraw accounts: ${OPERATOR_LOGIN}`,
      )
    })
  })

  // One rolled-back transaction: hand the schema to an owner without
  // CREATEROLE, as a managed database may, and provision as that role.
  it.each([false, true])(
    'revokes under an owner without CREATEROLE (operator role pre-created: %s)',
    async (preCreated) => {
      const conn = await ownerPool.connect()
      try {
        await conn.query(`
          BEGIN;
          CREATE ROLE test_plain_owner NOCREATEROLE;
          DROP OWNED BY app_operator;
          DROP ROLE ${OPERATOR_LOGIN}, app_operator;
          ${preCreated ? 'CREATE ROLE app_operator NOLOGIN;' : ''}
          ALTER SCHEMA public OWNER TO test_plain_owner;
          DO $$ DECLARE o record; BEGIN
            FOR o IN SELECT format('ALTER TABLE %s OWNER TO test_plain_owner', oid::regclass) AS q
              FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p')
              UNION ALL SELECT format('ALTER FUNCTION %s OWNER TO test_plain_owner', p.oid::regprocedure)
              FROM pg_proc p WHERE pronamespace = 'public'::regnamespace AND NOT EXISTS
                (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
            LOOP EXECUTE o.q; END LOOP;
          END $$;
          GRANT EXECUTE ON FUNCTION auth_grant_account(uuid, uuid, text) TO app_user;
          SET LOCAL ROLE test_plain_owner;
        `)
        await conn.query(provisionSql)
        const r = await conn.query(`
          SELECT has_function_privilege('app_user', 'auth_grant_account(uuid,uuid,text)', 'EXECUTE') AS runtime,
                 EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_operator') AS operator`)
        expect(r.rows[0]).toEqual({ runtime: false, operator: preCreated })
        if (preCreated) expect(await canExecuteOn(conn, 'app_operator')).toBe(true)
      } finally {
        await conn.query('ROLLBACK')
        conn.release()
      }
    },
  )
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
