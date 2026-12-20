// SPDX-License-Identifier: Apache-2.0
// Unit tests — no DB. The commitment FSM orchestration: core validates a
// transition via the SCHEMA's canTransition BEFORE any db call (hard rule 2),
// so the db transition helper is mocked and asserted called / not-called.
// Integration coverage (trigger backstop, resolved_at, events, cross-tenant)
// lives in test/integration/commitments.int.test.ts against real Postgres.
import { COMMITMENT_TRANSITIONS, type CommitmentStatus } from '@3ngram/schema'
import { afterEach, describe, expect, it, vi } from 'vitest'

const getCommitment = vi.fn()
const getCommitmentByMemoryId = vi.fn()
const dbCreateCommitment = vi.fn()
const dbTransitionCommitment = vi.fn()
const getMemoryById = vi.fn()
const archiveBlockerMemory = vi.fn()
const assertSessionRunOwned = vi.fn(async (..._a: unknown[]) => undefined)

// withTenant runs the body against a fake tx; the body only forwards to
// getMemoryById (also mocked), so a stub tx object suffices.
const FAKE_TX = { __tx: true }

vi.mock('@3ngram/db', () => ({
  getCommitment: (...a: unknown[]) => getCommitment(...a),
  getCommitmentByMemoryId: (...a: unknown[]) => getCommitmentByMemoryId(...a),
  createCommitment: (...a: unknown[]) => dbCreateCommitment(...a),
  transitionCommitment: (...a: unknown[]) => dbTransitionCommitment(...a),
  getMemoryById: (...a: unknown[]) => getMemoryById(...a),
  archiveBlockerMemory: (...a: unknown[]) => archiveBlockerMemory(...a),
  assertSessionRunOwned: (...a: unknown[]) => assertSessionRunOwned(...a),
  withTenant: (_userId: string, fn: (tx: unknown) => unknown) => fn(FAKE_TX),
  UnknownSessionRunError: class UnknownSessionRunError extends Error {
    readonly sessionRunId: string
    constructor(sessionRunId: string) {
      super('session run is not owned by this tenant')
      this.name = 'UnknownSessionRunError'
      this.sessionRunId = sessionRunId
    }
  },
  CommitmentNotFoundError: class CommitmentNotFoundError extends Error {
    readonly commitmentId: string
    readonly keyedBy: string
    constructor(commitmentId: string, keyedBy = 'commitment') {
      super('commitment not found for this tenant')
      this.name = 'CommitmentNotFoundError'
      this.commitmentId = commitmentId
      this.keyedBy = keyedBy
    }
  },
  BlockerNotFoundError: class BlockerNotFoundError extends Error {
    readonly memoryId: string
    constructor(memoryId: string) {
      super('no active blocker memory found for this tenant')
      this.name = 'BlockerNotFoundError'
      this.memoryId = memoryId
    }
  },
  CommitmentExistsError: class CommitmentExistsError extends Error {
    constructor() {
      super('exists')
      this.name = 'CommitmentExistsError'
    }
  },
  IllegalCommitmentTransitionError: class IllegalCommitmentTransitionError extends Error {
    constructor() {
      super('illegal')
      this.name = 'IllegalCommitmentTransitionError'
    }
  },
  CommitmentStateChangedError: class CommitmentStateChangedError extends Error {
    readonly commitmentId: string
    readonly expectedFrom: string
    constructor(commitmentId: string, expectedFrom: string) {
      super(`commitment is no longer in status '${expectedFrom}'`)
      this.name = 'CommitmentStateChangedError'
      this.commitmentId = commitmentId
      this.expectedFrom = expectedFrom
    }
  },
  SessionEpochFencedError: class SessionEpochFencedError extends Error {
    readonly sessionRunId: string
    readonly expectedEpoch: number
    constructor(sessionRunId: string, expectedEpoch: number) {
      super('session activation_epoch no longer matches the epoch this pass is fenced at')
      this.name = 'SessionEpochFencedError'
      this.sessionRunId = sessionRunId
      this.expectedEpoch = expectedEpoch
    }
  },
}))

// Pulled from the mocked module so the thrown shape matches what core catches.
const { UnknownSessionRunError } = (await import('@3ngram/db')) as unknown as {
  UnknownSessionRunError: new (id: string) => Error
}

const {
  BlockerNotFoundError,
  CommitmentNotFoundError,
  CommitmentStateChangedError,
  createCommitment,
  InvalidCommitmentTransitionError,
  ResolveReasonNotSupportedError,
  resolveByMemoryId,
  transition,
} = await import('../src/write/commitments.js')

const USER = '00000000-0000-7000-8000-000000000001'
const MEMORY = '00000000-0000-7000-8000-0000000000aa'
const COMMITMENT = '00000000-0000-7000-8000-0000000000bb'
const ACTOR = 'user_api' as const

const ALL_STATUSES = Object.keys(COMMITMENT_TRANSITIONS) as CommitmentStatus[]

afterEach(() => {
  getCommitment.mockReset()
  getCommitmentByMemoryId.mockReset()
  dbCreateCommitment.mockReset()
  dbTransitionCommitment.mockReset()
  getMemoryById.mockReset()
  archiveBlockerMemory.mockReset()
  assertSessionRunOwned.mockReset()
  assertSessionRunOwned.mockResolvedValue(undefined)
})

const RUN = '01890b6e-0000-7000-8000-0000000000cc'

describe('createCommitment', () => {
  it('forwards memoryId, actor, and metadata to the db helper', async () => {
    dbCreateCommitment.mockResolvedValue({ id: COMMITMENT, status: 'open' })
    const due = new Date('2026-07-01T00:00:00Z')

    const result = await createCommitment(USER, MEMORY, ACTOR, { owner: 'seb', dueAt: due })

    expect(result).toEqual({ id: COMMITMENT, status: 'open' })
    const call = dbCreateCommitment.mock.calls[0]?.[0]
    expect(call.userId).toBe(USER)
    expect(call.memoryId).toBe(MEMORY)
    expect(call.actorKind).toBe(ACTOR)
    expect(call.owner).toBe('seb')
    expect(call.dueAt).toBe(due)
  })
})

describe('transition (schema FSM validation, every legal/illegal pair)', () => {
  for (const from of ALL_STATUSES) {
    for (const to of ALL_STATUSES) {
      if (from === to) continue
      const legal = (COMMITMENT_TRANSITIONS[from] as readonly CommitmentStatus[]).includes(to)

      it(`${legal ? 'allows' : 'rejects'} ${from} -> ${to}`, async () => {
        getCommitment.mockResolvedValue({ id: COMMITMENT, memoryId: MEMORY, status: from })
        dbTransitionCommitment.mockResolvedValue({ id: COMMITMENT, status: to })

        if (legal) {
          const result = await transition(USER, COMMITMENT, to, ACTOR)
          expect(result).toEqual({ id: COMMITMENT, status: to })
          expect(dbTransitionCommitment).toHaveBeenCalledTimes(1)
          expect(dbTransitionCommitment.mock.calls[0]?.[0]).toMatchObject({ to })
        } else {
          await expect(transition(USER, COMMITMENT, to, ACTOR)).rejects.toBeInstanceOf(
            InvalidCommitmentTransitionError,
          )
          // The illegal pair NEVER reaches the DB — core is the primary guard.
          expect(dbTransitionCommitment).not.toHaveBeenCalled()
        }
      })
    }
  }

  it('treats a same-state transition as a no-op success (no db write)', async () => {
    getCommitment.mockResolvedValue({ id: COMMITMENT, memoryId: MEMORY, status: 'open' })

    const result = await transition(USER, COMMITMENT, 'open', ACTOR)

    expect(result).toEqual({ id: COMMITMENT, status: 'open' })
    expect(dbTransitionCommitment).not.toHaveBeenCalled()
    // No id supplied: nothing to validate, and the no-op must not invent a check.
    expect(assertSessionRunOwned).not.toHaveBeenCalled()
  })

  // The id-keyed `transition` surface takes no sessionRunId, so there is nothing
  // to validate here; the run-id no-op coverage lives on resolveByMemoryId below.

  it('throws CommitmentNotFoundError when the commitment is absent (RLS)', async () => {
    getCommitment.mockResolvedValue(undefined)

    await expect(transition(USER, COMMITMENT, 'resolved', ACTOR)).rejects.toBeInstanceOf(
      CommitmentNotFoundError,
    )
    expect(dbTransitionCommitment).not.toHaveBeenCalled()
  })

  it('carries the real from/to on the validation error', async () => {
    getCommitment.mockResolvedValue({ id: COMMITMENT, memoryId: MEMORY, status: 'resolved' })

    // resolved -> expired is illegal (resolved only -> open).
    await expect(transition(USER, COMMITMENT, 'expired', ACTOR)).rejects.toMatchObject({
      name: 'InvalidCommitmentTransitionError',
      from: 'resolved',
      to: 'expired',
    })
  })
})

describe('resolveByMemoryId (memory-keyed transition for the resolve tool)', () => {
  it('resolves memory -> commitment, then applies the FSM-validated transition', async () => {
    getCommitmentByMemoryId.mockResolvedValue({ id: COMMITMENT, memoryId: MEMORY, status: 'open' })
    dbTransitionCommitment.mockResolvedValue({ id: COMMITMENT, status: 'resolved' })

    const result = await resolveByMemoryId(USER, MEMORY, 'resolved', ACTOR)

    expect(result).toEqual({ id: COMMITMENT, status: 'resolved' })
    expect(getCommitmentByMemoryId.mock.calls[0]).toEqual([USER, MEMORY])
    // The transition targets the RESOLVED commitment id, not the memory id.
    expect(dbTransitionCommitment.mock.calls[0]?.[0]).toMatchObject({
      commitmentId: COMMITMENT,
      to: 'resolved',
    })
  })

  it('serves unresolve: resolved -> open is legal and reaches the db', async () => {
    getCommitmentByMemoryId.mockResolvedValue({
      id: COMMITMENT,
      memoryId: MEMORY,
      status: 'resolved',
    })
    dbTransitionCommitment.mockResolvedValue({ id: COMMITMENT, status: 'open' })

    const result = await resolveByMemoryId(USER, MEMORY, 'open', ACTOR)

    expect(result).toEqual({ id: COMMITMENT, status: 'open' })
    expect(dbTransitionCommitment).toHaveBeenCalledTimes(1)
  })

  it('throws CommitmentNotFoundError when no commitment rides the memory and it is not a blocker', async () => {
    getCommitmentByMemoryId.mockResolvedValue(undefined)
    // A non-blocker memory (e.g. a decision) with no commitment: not resolvable.
    getMemoryById.mockResolvedValue({ id: MEMORY, memoryType: 'decision', status: 'active' })

    await expect(resolveByMemoryId(USER, MEMORY, 'resolved', ACTOR)).rejects.toBeInstanceOf(
      CommitmentNotFoundError,
    )
    expect(dbTransitionCommitment).not.toHaveBeenCalled()
    expect(archiveBlockerMemory).not.toHaveBeenCalled()
  })

  it('throws CommitmentNotFoundError when the memory id is absent / not owned (RLS)', async () => {
    getCommitmentByMemoryId.mockResolvedValue(undefined)
    // RLS hides cross-tenant rows: getMemoryById returns undefined.
    getMemoryById.mockResolvedValue(undefined)

    await expect(resolveByMemoryId(USER, MEMORY, 'resolved', ACTOR)).rejects.toBeInstanceOf(
      CommitmentNotFoundError,
    )
    expect(archiveBlockerMemory).not.toHaveBeenCalled()
  })

  it('archives a BLOCKER memory (no commitment) instead of throwing — issue #271', async () => {
    getCommitmentByMemoryId.mockResolvedValue(undefined)
    getMemoryById.mockResolvedValue({ id: MEMORY, memoryType: 'blocker', status: 'active' })
    archiveBlockerMemory.mockResolvedValue({ id: MEMORY, status: 'archived' })

    const result = await resolveByMemoryId(USER, MEMORY, 'resolved', ACTOR)

    expect(result).toEqual({ id: MEMORY, status: 'archived' })
    expect(archiveBlockerMemory.mock.calls[0]).toEqual([USER, MEMORY, ACTOR, undefined])
    // The commitment FSM path is NOT touched for a blocker.
    expect(dbTransitionCommitment).not.toHaveBeenCalled()
  })

  it('ignores the requested status for a blocker — any target archives it', async () => {
    getCommitmentByMemoryId.mockResolvedValue(undefined)
    getMemoryById.mockResolvedValue({ id: MEMORY, memoryType: 'blocker', status: 'active' })
    archiveBlockerMemory.mockResolvedValue({ id: MEMORY, status: 'archived' })

    // Pass 'expired' — for a blocker it still archives (the status is ignored).
    const result = await resolveByMemoryId(USER, MEMORY, 'expired', ACTOR)

    expect(result.status).toBe('archived')
    expect(archiveBlockerMemory).toHaveBeenCalledTimes(1)
  })

  it('maps a lost blocker-archive race (BlockerNotFoundError) to CommitmentNotFoundError', async () => {
    getCommitmentByMemoryId.mockResolvedValue(undefined)
    getMemoryById.mockResolvedValue({ id: MEMORY, memoryType: 'blocker', status: 'active' })
    archiveBlockerMemory.mockRejectedValue(new BlockerNotFoundError(MEMORY))

    await expect(resolveByMemoryId(USER, MEMORY, 'resolved', ACTOR)).rejects.toBeInstanceOf(
      CommitmentNotFoundError,
    )
  })

  it('rejects an illegal transition BEFORE the db, with the real from/to', async () => {
    getCommitmentByMemoryId.mockResolvedValue({
      id: COMMITMENT,
      memoryId: MEMORY,
      status: 'resolved',
    })

    await expect(resolveByMemoryId(USER, MEMORY, 'expired', ACTOR)).rejects.toMatchObject({
      name: 'InvalidCommitmentTransitionError',
      from: 'resolved',
      to: 'expired',
    })
    expect(dbTransitionCommitment).not.toHaveBeenCalled()
  })

  it('treats a same-state transition as a no-op success (no db write)', async () => {
    getCommitmentByMemoryId.mockResolvedValue({ id: COMMITMENT, memoryId: MEMORY, status: 'open' })

    const result = await resolveByMemoryId(USER, MEMORY, 'open', ACTOR)

    expect(result).toEqual({ id: COMMITMENT, status: 'open' })
    expect(dbTransitionCommitment).not.toHaveBeenCalled()
    expect(assertSessionRunOwned).not.toHaveBeenCalled()
  })

  it('validates a supplied sessionRunId even on a same-state no-op', async () => {
    // The early return skips dbTransitionCommitment, which is where an unowned
    // run id is normally rejected. Idempotency is about the commitment's state,
    // not about which inputs get checked.
    getCommitmentByMemoryId.mockResolvedValue({ id: COMMITMENT, memoryId: MEMORY, status: 'open' })

    const result = await resolveByMemoryId(USER, MEMORY, 'open', ACTOR, RUN)

    expect(result).toEqual({ id: COMMITMENT, status: 'open' })
    expect(assertSessionRunOwned).toHaveBeenCalledWith(USER, RUN)
    expect(dbTransitionCommitment).not.toHaveBeenCalled()
  })

  // Issue #234: the optional reason rides the same transition write.
  it('forwards a reason to the db transition with the session run id', async () => {
    getCommitmentByMemoryId.mockResolvedValue({ id: COMMITMENT, memoryId: MEMORY, status: 'open' })
    dbTransitionCommitment.mockResolvedValue({ id: COMMITMENT, status: 'resolved' })

    await resolveByMemoryId(USER, MEMORY, 'resolved', ACTOR, RUN, 'PR #234')

    expect(dbTransitionCommitment.mock.calls[0]?.[0]).toMatchObject({
      commitmentId: COMMITMENT,
      to: 'resolved',
      expectedFrom: 'open',
      sessionRunId: RUN,
      resolutionReason: 'PR #234',
    })
  })

  it('passes no reason when none is given, so the db clears the previous one', async () => {
    getCommitmentByMemoryId.mockResolvedValue({
      id: COMMITMENT,
      memoryId: MEMORY,
      status: 'resolved',
    })
    dbTransitionCommitment.mockResolvedValue({ id: COMMITMENT, status: 'open' })

    await resolveByMemoryId(USER, MEMORY, 'open', ACTOR)

    expect(dbTransitionCommitment.mock.calls[0]?.[0].resolutionReason).toBeUndefined()
  })

  it('stores nothing for a reason on a same-state no-op', async () => {
    getCommitmentByMemoryId.mockResolvedValue({
      id: COMMITMENT,
      memoryId: MEMORY,
      status: 'resolved',
    })

    const result = await resolveByMemoryId(USER, MEMORY, 'resolved', ACTOR, undefined, 'late')

    expect(result).toEqual({ id: COMMITMENT, status: 'resolved' })
    expect(dbTransitionCommitment).not.toHaveBeenCalled()
  })

  it('rejects a reason on a BLOCKER before archiving it (no silent drop)', async () => {
    getCommitmentByMemoryId.mockResolvedValue(undefined)
    getMemoryById.mockResolvedValue({ id: MEMORY, memoryType: 'blocker', status: 'active' })

    const attempt = resolveByMemoryId(USER, MEMORY, 'resolved', ACTOR, undefined, 'PR #234')

    await expect(attempt).rejects.toBeInstanceOf(ResolveReasonNotSupportedError)
    await expect(attempt).rejects.toMatchObject({ memoryId: MEMORY })
    await expect(attempt).rejects.not.toHaveProperty('message', expect.stringContaining('PR #234'))
    expect(archiveBlockerMemory).not.toHaveBeenCalled()
    expect(dbTransitionCommitment).not.toHaveBeenCalled()
  })

  it('keeps the not-found contract for a reason on a non-resolvable id', async () => {
    getCommitmentByMemoryId.mockResolvedValue(undefined)
    getMemoryById.mockResolvedValue({ id: MEMORY, memoryType: 'decision', status: 'active' })

    await expect(
      resolveByMemoryId(USER, MEMORY, 'resolved', ACTOR, undefined, 'PR #234'),
    ).rejects.toBeInstanceOf(CommitmentNotFoundError)
  })

  it('fails a same-state no-op carrying a run id this tenant does not own', async () => {
    getCommitmentByMemoryId.mockResolvedValue({ id: COMMITMENT, memoryId: MEMORY, status: 'open' })
    assertSessionRunOwned.mockRejectedValue(new UnknownSessionRunError(RUN))

    await expect(resolveByMemoryId(USER, MEMORY, 'open', ACTOR, RUN)).rejects.toMatchObject({
      name: 'UnknownSessionRunError',
      sessionRunId: RUN,
    })
    expect(dbTransitionCommitment).not.toHaveBeenCalled()
  })
})

// The ASYMMETRIC race the delta audit found: the closer's path was guarded by
// the compare-and-set while the interactive paths (transition / resolveByMemoryId,
// i.e. the MCP + REST user surfaces) were not. A commitment briefed into a closed
// session AND open in a live one could therefore be resolved twice — the closer's
// guarded write landing first, the user's unguarded UPDATE still matching, the
// FSM trigger waving resolved -> resolved through, and a second resolve event
// appended under the user's provenance.
describe('user path vs closer race (delta audit P1)', () => {
  it('guards the USER path with expectedFrom too', async () => {
    getCommitmentByMemoryId.mockResolvedValue({ id: COMMITMENT, memoryId: MEMORY, status: 'open' })
    dbTransitionCommitment.mockResolvedValue({ id: COMMITMENT, status: 'resolved' })

    await resolveByMemoryId(USER, MEMORY, 'resolved', ACTOR)

    const call = dbTransitionCommitment.mock.calls[0]?.[0] as Record<string, unknown>
    expect(call.expectedFrom).toBe('open')
  })

  it('guards the id-keyed transition() surface too', async () => {
    getCommitment.mockResolvedValue({ id: COMMITMENT, memoryId: MEMORY, status: 'open' })
    dbTransitionCommitment.mockResolvedValue({ id: COMMITMENT, status: 'waiting' })

    await transition(USER, COMMITMENT, 'waiting', ACTOR)

    const call = dbTransitionCommitment.mock.calls[0]?.[0] as Record<string, unknown>
    expect(call.expectedFrom).toBe('open')
  })

  it('the user LOSING to the closer gets idempotent success, and writes no second event', async () => {
    // Both saw 'open'. The closer resolved first. The user's CAS matches zero
    // rows; the re-read shows the row already in the status they asked for, so
    // they get the ordinary success shape — not a 500, and not a duplicate
    // resolve event.
    getCommitmentByMemoryId.mockResolvedValue({ id: COMMITMENT, memoryId: MEMORY, status: 'open' })
    getCommitment.mockResolvedValue({ id: COMMITMENT, memoryId: MEMORY, status: 'resolved' })
    dbTransitionCommitment.mockRejectedValue(new CommitmentStateChangedError(COMMITMENT, 'open'))

    await expect(resolveByMemoryId(USER, MEMORY, 'resolved', ACTOR)).resolves.toEqual({
      id: COMMITMENT,
      status: 'resolved',
    })
    // Exactly one write attempt: the loop head sees the row already reached the
    // target and returns without trying again.
    expect(dbTransitionCommitment).toHaveBeenCalledOnce()
  })

  it('reports the REAL from-status when the winner moved it somewhere unreachable', async () => {
    // e.g. the surfacing sweep expired it. Reporting the stale 'open' would send
    // the caller chasing a transition that was never the problem.
    getCommitmentByMemoryId.mockResolvedValue({ id: COMMITMENT, memoryId: MEMORY, status: 'open' })
    getCommitment.mockResolvedValue({ id: COMMITMENT, memoryId: MEMORY, status: 'expired' })
    dbTransitionCommitment.mockRejectedValue(new CommitmentStateChangedError(COMMITMENT, 'open'))

    await expect(resolveByMemoryId(USER, MEMORY, 'resolved', ACTOR)).rejects.toMatchObject({
      name: 'InvalidCommitmentTransitionError',
      from: 'expired',
      to: 'resolved',
    })
  })

  it('retries once when the new state still permits the target', async () => {
    getCommitment.mockResolvedValue({ id: COMMITMENT, memoryId: MEMORY, status: 'waiting' })
    dbTransitionCommitment
      .mockRejectedValueOnce(new CommitmentStateChangedError(COMMITMENT, 'open'))
      .mockResolvedValueOnce({ id: COMMITMENT, status: 'resolved' })

    await expect(transition(USER, COMMITMENT, 'resolved', ACTOR)).resolves.toEqual({
      id: COMMITMENT,
      status: 'resolved',
    })

    expect(dbTransitionCommitment).toHaveBeenCalledTimes(2)
    const second = dbTransitionCommitment.mock.calls[1]?.[0] as Record<string, unknown>
    // The retry CASes from the REFRESHED status, not the stale one.
    expect(second.expectedFrom).toBe('waiting')
  })

  it('surfaces a persistent conflict as CommitmentStateChangedError, not a fake illegal transition', async () => {
    // Bounded: it does not retry forever, and it does not mislabel a write
    // conflict as a bad request. Both transports map this to 409.
    getCommitment.mockResolvedValue({ id: COMMITMENT, memoryId: MEMORY, status: 'waiting' })
    dbTransitionCommitment.mockRejectedValue(new CommitmentStateChangedError(COMMITMENT, 'open'))

    await expect(transition(USER, COMMITMENT, 'resolved', ACTOR)).rejects.toMatchObject({
      name: 'CommitmentStateChangedError',
    })
    expect(dbTransitionCommitment).toHaveBeenCalledTimes(3)
  })

  it('maps a vanished commitment to not-found rather than looping', async () => {
    getCommitment.mockResolvedValue(undefined)
    getCommitmentByMemoryId.mockResolvedValue({ id: COMMITMENT, memoryId: MEMORY, status: 'open' })
    dbTransitionCommitment.mockRejectedValue(new CommitmentStateChangedError(COMMITMENT, 'open'))

    await expect(resolveByMemoryId(USER, MEMORY, 'resolved', ACTOR)).rejects.toMatchObject({
      name: 'CommitmentNotFoundError',
    })
  })
})
