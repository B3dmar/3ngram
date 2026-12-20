// SPDX-License-Identifier: Apache-2.0
// Unit tests — no DB. getAgentSessionRun() turns a missing row into
// UnknownSessionRunError: RLS makes not-owned and not-found one answer, so a
// foreign or nonexistent run id fails the same way instead of returning empty.
import { describe, expect, it, vi } from 'vitest'

const readAgentSessionRun = vi.fn()

vi.mock('@3ngram/db', () => ({
  readAgentSessionRun: (...a: unknown[]) => readAgentSessionRun(...a),
  withTenant: (_userId: string, fn: (tx: unknown) => unknown) => fn({}),
  UnknownSessionRunError: class UnknownSessionRunError extends Error {
    readonly sessionRunId: string
    constructor(sessionRunId: string) {
      super('unknown session run')
      this.name = 'UnknownSessionRunError'
      this.sessionRunId = sessionRunId
    }
  },
}))

const { UnknownSessionRunError } = await import('@3ngram/db')
const { getAgentSessionRun } = await import('../src/session/lifecycle.js')

const USER = '00000000-0000-7000-8000-000000000001'
const RUN = '00000000-0000-7000-8000-0000000000a1'

describe('getAgentSessionRun', () => {
  it('fails an unknown or foreign run id with UnknownSessionRunError', async () => {
    readAgentSessionRun.mockResolvedValue(undefined)
    await expect(getAgentSessionRun(USER, RUN)).rejects.toBeInstanceOf(UnknownSessionRunError)
  })

  it('returns the row it read', async () => {
    const row = { id: RUN }
    readAgentSessionRun.mockResolvedValue(row)
    await expect(getAgentSessionRun(USER, RUN)).resolves.toBe(row)
  })
})
