// SPDX-License-Identifier: Apache-2.0
// grantAccount maps only auth_grant_account's own SQLSTATE to
// unverified_account. 55000, which Postgres also raises for a database that
// does not accept connections, stays the database error it is.
import { randomUUID } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { grantAccount } from '../src/account-grants.js'

const execute = vi.fn()
vi.mock('../src/client.js', () => ({ getAdminDb: () => ({ execute }) }))

const failure = (code: string) => Object.assign(new Error('driver error'), { code })
const grant = () => grantAccount(randomUUID(), randomUUID(), 'Acme')

describe('grantAccount database errors', () => {
  // A block body: vitest would run a returned function as the teardown.
  beforeEach(() => {
    execute.mockReset()
  })

  it('leaves another 55000 unmapped', async () => {
    const error = failure('55000')
    execute.mockRejectedValue(error)
    await expect(grant()).rejects.toBe(error)
  })

  it("maps the function's own refusal and keeps the cause", async () => {
    const error = failure('NG001')
    execute.mockRejectedValue(error)
    await expect(grant()).rejects.toMatchObject({ reason: 'unverified_account', cause: error })
  })
})
