// SPDX-License-Identifier: Apache-2.0
// resolveConsentSubject (issue #506): which account a consent approval mints
// its code for. Pure: the resolver is the deployment's policy, injected.
import { describe, expect, it, vi } from 'vitest'
import {
  pickerChoiceAccount,
  resolveConsentSubject,
  resolvePickerTargets,
} from '../src/auth/act-as.js'

// LOGIN has hex letters, so a missing case fold shows: LOGIN.toUpperCase() !== LOGIN.
const LOGIN = '1111111a-1111-4111-8111-11111111111b'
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
      userId: TENANT,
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

describe('resolvePickerTargets', () => {
  it('offers the granted accounts, in the resolver order, without the login itself', async () => {
    const mixed = async () => [
      { tenantId: TENANT, label: 'Team' },
      { tenantId: LOGIN.toUpperCase(), label: 'Me' },
      { tenantId: OTHER, label: 'Other' },
    ]
    expect(await resolvePickerTargets(LOGIN, mixed)).toEqual([
      { tenantId: TENANT, label: 'Team' },
      { tenantId: OTHER, label: 'Other' },
    ])
  })

  it('offers nothing with no resolver, no grants, or only the login itself', async () => {
    const self = async () => [{ tenantId: LOGIN, label: 'Me' }]
    expect(await resolvePickerTargets(LOGIN, undefined)).toEqual([])
    expect(await resolvePickerTargets(OTHER, grants)).toEqual([])
    expect(await resolvePickerTargets(LOGIN, self)).toEqual([])
  })

  it('lets a resolver failure propagate', async () => {
    const broken = async () => {
      throw new Error('policy store down')
    }
    await expect(resolvePickerTargets(LOGIN, broken)).rejects.toThrow('policy store down')
  })
})

describe('pickerChoiceAccount', () => {
  it('reads the own id, in any case, as the login itself', () => {
    expect(pickerChoiceAccount(LOGIN, LOGIN)).toBeUndefined()
    expect(pickerChoiceAccount(LOGIN, LOGIN.toUpperCase())).toBeUndefined()
  })

  it('passes any other choice on unchanged, still to be resolved', () => {
    expect(pickerChoiceAccount(LOGIN, TENANT)).toBe(TENANT)
    expect(pickerChoiceAccount(LOGIN, OTHER)).toBe(OTHER)
  })
})
