// SPDX-License-Identifier: Apache-2.0
// Copies a throwaway local database and drops the copies again, for evals that need the same
// seeded data many times. Not part of the published package. CREATE and DROP DATABASE cannot run
// inside a transaction, so withTenant() does not apply, and no tenant data is read or written here.
import { randomBytes } from 'node:crypto'
import pg from 'pg'

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]']

/** `ownerUrl` is the owner's connection to any database on the server; it must be this machine. */
export function databaseCopies(ownerUrl) {
  const url = new URL(ownerUrl)
  // The driver lets a query parameter such as ?host= override the host, so none is accepted.
  if (!LOCAL_HOSTS.includes(url.hostname) || url.search !== '') {
    throw new Error('databases are only copied on this machine')
  }
  url.pathname = '/postgres' // an open connection to a database blocks copying it
  const made = new Set()

  async function run(statement) {
    // TRUSTED: owner connection to a throwaway local server, checked above; it only creates and
    // drops whole databases, which no transaction (and so no withTenant) can hold.
    const ownerConn = new pg.Client({ connectionString: url.href })
    await ownerConn.connect()
    try {
      await ownerConn.query(statement)
    } finally {
      await ownerConn.end()
    }
  }
  async function drop(name) {
    if (!made.has(name)) throw new Error('not a copy made here')
    await run(`DROP DATABASE "${name}" WITH (FORCE)`)
    made.delete(name)
  }
  return {
    /** Returns the new database's name. */
    async copy(from) {
      const name = `outcome_${randomBytes(6).toString('hex')}`
      await run(`CREATE DATABASE "${name}" TEMPLATE "${from.replaceAll('"', '""')}"`)
      made.add(name)
      return name
    },
    drop,
    async dropAll() {
      for (const name of [...made]) await drop(name)
    },
  }
}
