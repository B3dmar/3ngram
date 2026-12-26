// SPDX-License-Identifier: Apache-2.0
// The login handle (issue #574): what a transport holds between the credential
// check and the code mint. It must show the login's id and nothing of the
// password hash, and nothing but a handle core made may open.
import { inspect } from 'node:util'
import { describe, expect, it } from 'vitest'
import * as authBarrel from '../src/auth/index.js'
import { openLogin, sealLogin } from '../src/auth/login-handle.js'

const LOGIN = {
  userId: '11111111-1111-4111-8111-111111111111',
  passwordHash: '$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNoaGFzaA',
}

describe('login handle', () => {
  it('opens to the login it was sealed from', () => {
    const handle = sealLogin(LOGIN)
    expect(handle.userId).toBe(LOGIN.userId)
    expect(openLogin(handle)).toEqual(LOGIN)
  })

  it('shows the id and nothing of the hash, however it is read', () => {
    const handle = sealLogin(LOGIN)
    expect(Object.keys(handle)).toEqual(['userId'])
    expect(Reflect.ownKeys(handle)).toEqual(['userId'])
    expect(JSON.stringify(handle)).toBe(JSON.stringify({ userId: LOGIN.userId }))
    expect(inspect(handle, { showHidden: true, depth: null })).not.toContain(LOGIN.passwordHash)
    expect(JSON.stringify({ ...handle })).not.toContain('argon2id')
    expect(String(handle)).not.toContain('argon2id')
    expect('passwordHash' in handle).toBe(false)
  })

  it('cannot be changed to another login', () => {
    const handle = sealLogin(LOGIN)
    expect(Object.isFrozen(handle)).toBe(true)
    expect(() => {
      ;(handle as { userId: string }).userId = 'someone-else'
    }).toThrow(TypeError)
    expect(openLogin(handle).userId).toBe(LOGIN.userId)
  })

  it('opens nothing but a handle it made', () => {
    const handle = sealLogin(LOGIN)
    const open = openLogin as (value: unknown) => unknown
    const lookAlikes = [
      undefined,
      null,
      'handle',
      {},
      { userId: LOGIN.userId },
      { ...LOGIN },
      { ...handle },
      Object.create(handle),
      JSON.parse(JSON.stringify(handle)),
      structuredClone(handle),
    ]
    for (const value of lookAlikes) {
      expect(() => open(value)).toThrow('not a verified login')
    }
  })

  it('keeps each handle to its own login', () => {
    const other = { userId: '22222222-2222-4222-8222-222222222222', passwordHash: 'other-hash' }
    const a = sealLogin(LOGIN)
    const b = sealLogin(other)
    expect(openLogin(a)).toEqual(LOGIN)
    expect(openLogin(b)).toEqual(other)
  })

  it('is not reachable from the package: a transport can neither seal nor open', () => {
    expect(Object.keys(authBarrel)).not.toContain('sealLogin')
    expect(Object.keys(authBarrel)).not.toContain('openLogin')
  })
})
