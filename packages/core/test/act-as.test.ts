// SPDX-License-Identifier: Apache-2.0
// resolveConsentSubject (issue #506): which account a consent approval mints
// its code for. Pure: the resolver is the deployment's policy, injected.
import { describe, expect, it, vi } from 'vitest'
import { resolveConsentSubject } from '../src/auth/act-as.js'

const LOGIN = '11111111-1111-4111-8111-111111111111'
const TENANT = 'abcdef22-2222-4222-8222-2222222222ef'
const OTHER = '33333333-3333-4333-8333-333333333333'

const grants = vi.fn(async (loginUserId: string) =>
  loginUserId === LOGIN ? [{ tenantId: TENANT, label: 'Team' }] : [],
)

describe('resolveConsentSubject', () => {
  it('is the login itself when no account is requested, without asking the resolver', async () => {
    grants.mockClear()
    expect(await resolveConsentSubject(LOGIN, undefined, grants)).toEqual({ userId: LOGIN })
    expect(grants).not.toHaveBeenCalled()
  })

  it('mints for a granted account and names the login as actor', async () => {
    expect(await resolveConsentSubject(LOGIN, TENANT, grants)).toEqual({
      userId: TENANT,
      actorUserId: LOGIN,
    })
  })

  it('matches a granted account whatever the case of the submitted id', async () => {
    const upper = TENANT.toUpperCase()
    expect(upper).not.toBe(TENANT)
    expect(await resolveConsentSubject(LOGIN, upper, grants)).toEqual({
      userId: TENANT,
      actorUserId: LOGIN,
    })
  })

  it('matches when the resolver returns the id in another case, and mints for its id', async () => {
    const shouting = async () => [{ tenantId: TENANT.toUpperCase(), label: 'Team' }]
    expect(await resolveConsentSubject(LOGIN, TENANT, shouting)).toEqual({
      userId: TENANT.toUpperCase(),
      actorUserId: LOGIN,
    })
  })

  it('refuses an account the resolver does not grant this login', async () => {
    expect(await resolveConsentSubject(LOGIN, OTHER, grants)).toBeUndefined()
    expect(await resolveConsentSubject(OTHER, TENANT, grants)).toBeUndefined()
  })

  it('refuses any requested account when there is no resolver, even the login itself', async () => {
    expect(await resolveConsentSubject(LOGIN, TENANT, undefined)).toBeUndefined()
    expect(await resolveConsentSubject(LOGIN, LOGIN, undefined)).toBeUndefined()
  })

  it('records no actor when the granted account is the login itself', async () => {
    const self = async () => [{ tenantId: LOGIN, label: 'Me' }]
    expect(await resolveConsentSubject(LOGIN, LOGIN, self)).toEqual({ userId: LOGIN })
  })

  it('lets a resolver failure propagate, so the approval fails closed', async () => {
    const broken = async () => {
      throw new Error('policy store down')
    }
    await expect(resolveConsentSubject(LOGIN, TENANT, broken)).rejects.toThrow('policy store down')
  })
})
