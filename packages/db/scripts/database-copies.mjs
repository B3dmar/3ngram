// SPDX-License-Identifier: Apache-2.0
// Copies a throwaway local database and drops the copies again, for evals that need the same
// seeded data many times. Not part of the published package. CREATE and DROP DATABASE cannot run
// inside a transaction, so withTenant() does not apply, and no tenant data is read or written here.
import { randomBytes } from 'node:crypto'
import pg from 'pg'

const PROTOCOLS = ['postgres:', 'postgresql:'] // the driver reads others, such as socket:, differently
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]']
const TIMEOUT_MS = 60_000

/** `ownerUrl` is the owner's connection to any database on the server; it must be this machine. */
export function databaseCopies(ownerUrl) {
  const url = new URL(ownerUrl)
  // The driver lets a query parameter such as ?host= override the host, so none is accepted.
  const local = PROTOCOLS.includes(url.protocol) && LOCAL_HOSTS.includes(url.hostname)
  if (!local || url.search !== '') throw new Error('databases are only copied on this machine')
  url.pathname = '/postgres' // an open connection to a database blocks copying it
  const made = new Set()

  async function run(statement) {
    // TRUSTED: owner connection to a throwaway local server, checked above; it only creates and
    // drops whole databases, which no transaction (and so no withTenant) can hold.
    const ownerConn = new pg.Client({
      connectionString: url.href,
      connectionTimeoutMillis: TIMEOUT_MS,
      query_timeout: TIMEOUT_MS,
    })
    await ownerConn.connect()
    try {
      await ownerConn.query(statement)
    } finally {
      await ownerConn.end()
    }
  }
  async function drop(name) {
    if (!made.has(name)) throw new Error('not a copy made here')
    await run(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
    made.delete(name)
  }
  return {
    /**
     * Returns the new database's name. A local server may hold real data, so only a database whose
     * name ends in `_test`, or a copy made here, is copied.
     */
    async copy(from) {
      if (!made.has(from) && !/^\w+_test$/.test(from)) {
        throw new Error('only a database whose name ends in _test is copied')
      }
      const name = `outcome_${randomBytes(6).toString('hex')}`
      made.add(name) // before it exists, so one that was made but not confirmed is dropped too
      await run(`CREATE DATABASE "${name}" TEMPLATE "${from}"`)
      return name
    },
    drop,
    /** Tries every copy, and only then reports the first that failed. */
    async dropAll() {
      const results = await Promise.allSettled([...made].map(drop))
      const failed = results.find(({ status }) => status === 'rejected')
      if (failed) throw failed.reason
    },
  }
}
