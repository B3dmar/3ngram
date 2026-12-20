// SPDX-License-Identifier: Apache-2.0
// Lease-expiry sweep policy: no database, no Redis.
//
// What matters is the fan-out shape (one pre-tenant enumeration, then
// per-tenant work), that every closed excerpt is cleared at once, and that a
// per-tenant failure is NOT swallowed into a falsely-green run.
import { describe, expect, it } from 'vitest'
import { type SessionSweepRepo, sweepSessions } from '../src/admin/session-sweep.js'

const NOW = new Date('2026-08-23T12:00:00.000Z')

function fakeRepo(overrides: Partial<SessionSweepRepo> = {}): SessionSweepRepo {
  return {
    listTenantIds: async () => ['tenant-a'],
    sweepExpiredLeases: async () => [{ sessionRunId: 'run-1', activationEpoch: 1 }],
    expireStaleExcerpts: async () => 0,
    ...overrides,
  }
}

describe('sweepSessions', () => {
  it('counts the rows it closed and the excerpts it cleared', async () => {
    const result = await sweepSessions(fakeRepo({ expireStaleExcerpts: async () => 3 }), NOW)
    expect(result).toEqual({ tenantsScanned: 1, implicitlyClosed: 1, excerptsExpired: 3 })
  })

  it('fans out per tenant off ONE pre-tenant enumeration', async () => {
    const scanned: string[] = []
    const repo = fakeRepo({
      listTenantIds: async () => ['a', 'b', 'c'],
      sweepExpiredLeases: async (userId) => {
        scanned.push(userId)
        return []
      },
    })
    const result = await sweepSessions(repo, NOW)

    expect(scanned).toEqual(['a', 'b', 'c'])
    expect(result.tenantsScanned).toBe(3)
  })

  it('passes the configured batch bound down to both per-tenant queries', async () => {
    const limits: number[] = []
    const repo = fakeRepo({
      sweepExpiredLeases: async (_userId, _now, limit) => {
        limits.push(limit)
        return []
      },
      expireStaleExcerpts: async (_userId, _before, limit) => {
        limits.push(limit)
        return 0
      },
    })
    await sweepSessions(repo, NOW, { limitPerTenant: 5 })
    expect(limits).toEqual([5, 5])
  })

  it('clears every closed excerpt at once: the floor is the injected clock', async () => {
    // No closer is left to read an excerpt, so none waits out a TTL.
    let floor: Date | undefined
    await sweepSessions(
      fakeRepo({
        expireStaleExcerpts: async (_userId, before) => {
          floor = before
          return 0
        },
      }),
      NOW,
    )
    expect(floor).toEqual(NOW)
  })

  it('propagates a per-tenant failure instead of reporting a green pass', async () => {
    const repo = fakeRepo({
      listTenantIds: async () => ['a', 'b'],
      sweepExpiredLeases: async (userId) => {
        if (userId === 'b') throw new Error('deadlock')
        return []
      },
    })
    await expect(sweepSessions(repo, NOW)).rejects.toThrow('deadlock')
  })
})
