// SPDX-License-Identifier: Apache-2.0
// Integration — a commitment's doneWhen (issue #662) through core remember()
// and revise() against the real runtime role, plus revise's dueAt.
//
//   - each kind is accepted: a GitHub issue URL, a GitHub PR URL, and the
//     memory id of this tenant's commitment or blocker;
//   - a non-GitHub URL and a GitHub URL of any other shape are rejected at the
//     schema (ZodError), writing nothing;
//   - another tenant's memory id is rejected with the SAME typed error and
//     message as a nonexistent id (and as a memory of another type), and the
//     whole write rolls back, memory row included;
//   - revise carries dueAt and doneWhen when omitted, replaces them when given,
//     clears them with null, and sets them when promoting into a commitment;
//   - briefing (open and overdue), the batch read and the single-id detail read
//     it back as stored, null when none, and only where a commitment row rides.
import { closeDb, DoneWhenTargetNotFoundError } from '@3ngram/db'
import type { ActorKind } from '@3ngram/schema'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  closePools,
  ownerPool,
  resetDomainTables,
  seedUser,
} from '../../../db/test/integration/helpers.js'
import { briefing } from '../../src/read/briefing.js'
import { getMemoriesByIds, getMemoryById } from '../../src/read/memory.js'
import { remember } from '../../src/write/remember.js'
import { revise } from '../../src/write/revise.js'

let userA: string
let userB: string

const ACTOR: ActorKind = 'user_api'
const PR = 'https://github.com/B3dmar/3ngram/pull/660'
const ISSUE = 'https://github.com/B3dmar/3ngram/issues/166'

/** A ZodError from the schema boundary (core takes no direct zod dependency). */
const SCHEMA_REJECTION = { name: 'ZodError' }

let counter = 0
const memory = (memoryType: string, extra: Record<string, unknown> = {}) => ({
  memoryType,
  topic: 'done-when',
  content: `done-when fixture ${memoryType} ${++counter}`,
  ...extra,
})

async function row(memoryId: string) {
  const r = await ownerPool.query<{ done_when: string | null; due_at: Date | null }>(
    'SELECT done_when, due_at FROM commitments WHERE memory_id = $1',
    [memoryId],
  )
  return r.rows[0]
}

async function memoryCount(userId: string): Promise<number> {
  const r = await ownerPool.query('SELECT count(*)::int AS n FROM memories WHERE user_id = $1', [
    userId,
  ])
  return r.rows[0].n
}

beforeAll(async () => {
  userA = await seedUser('done-when-a@test.local')
  userB = await seedUser('done-when-b@test.local')
})
beforeEach(resetDomainTables)
afterAll(async () => {
  await resetDomainTables()
  await closeDb()
  await closePools()
})

describe('remember doneWhen (issue #662)', () => {
  it('accepts each kind and stores it on the commitment row', async () => {
    const { id: commitmentTarget } = await remember(userA, memory('commitment'), ACTOR)
    const { id: blockerTarget } = await remember(userA, memory('blocker'), ACTOR)
    for (const doneWhen of [PR, ISSUE, commitmentTarget, blockerTarget]) {
      const { id } = await remember(userA, memory('commitment', { doneWhen }), ACTOR)
      expect((await row(id))?.done_when).toBe(doneWhen)
    }
  })

  it('rejects a non-GitHub URL and a GitHub URL of another shape at the schema', async () => {
    for (const doneWhen of ['https://gitlab.com/o/r/issues/1', 'https://github.com/o/r/pull/1/']) {
      await expect(
        remember(userA, memory('commitment', { doneWhen }), ACTOR),
      ).rejects.toMatchObject(SCHEMA_REJECTION)
    }
    expect(await memoryCount(userA)).toBe(0)
  })

  it("rejects another tenant's id exactly like a missing id or another type, writing nothing", async () => {
    const { id: foreign } = await remember(userB, memory('commitment'), ACTOR)
    const { id: decision } = await remember(userA, memory('decision'), ACTOR)
    const messages: string[] = []
    for (const doneWhen of [foreign, crypto.randomUUID(), decision]) {
      const error = await remember(userA, memory('commitment', { doneWhen }), ACTOR).then(
        () => null,
        (e: unknown) => e,
      )
      expect(error).toBeInstanceOf(DoneWhenTargetNotFoundError)
      messages.push((error as Error).message)
    }
    expect(new Set(messages).size).toBe(1)
    expect(messages[0]).not.toContain(foreign)
    // Only the decision fixture was written: each refused commitment rolled back.
    expect(await memoryCount(userA)).toBe(1)
  })

  it('rejects a doneWhen value on a non-commitment and accepts null there', async () => {
    await expect(remember(userA, memory('note', { doneWhen: PR }), ACTOR)).rejects.toMatchObject(
      SCHEMA_REJECTION,
    )
    await expect(remember(userA, memory('note', { doneWhen: null }), ACTOR)).resolves.toMatchObject(
      { id: expect.any(String) },
    )
  })
})

describe('revise dueAt and doneWhen (issue #662)', () => {
  const DUE = new Date('2026-12-30T17:00:00.000Z')
  const LATER = new Date('2027-01-15T09:00:00.000Z')
  const successor = (predecessorId: string, extra: Record<string, unknown> = {}) =>
    memory('commitment', { predecessorId, ...extra })

  it('carries both when omitted, replaces them when given, clears them with null', async () => {
    const { id: first } = await remember(
      userA,
      memory('commitment', { doneWhen: PR, dueAt: DUE.toISOString() }),
      ACTOR,
    )
    const { id: carried } = await revise(userA, successor(first), ACTOR)
    expect(await row(carried)).toEqual({ done_when: PR, due_at: DUE })

    const { id: replaced } = await revise(
      userA,
      successor(carried, { doneWhen: ISSUE, dueAt: LATER.toISOString() }),
      ACTOR,
    )
    expect(await row(replaced)).toEqual({ done_when: ISSUE, due_at: LATER })

    const { id: cleared } = await revise(
      userA,
      successor(replaced, { doneWhen: null, dueAt: null }),
      ACTOR,
    )
    expect(await row(cleared)).toEqual({ done_when: null, due_at: null })
  })

  it('sets both when promoting a note into a commitment', async () => {
    const { id: note } = await remember(userA, memory('note'), ACTOR)
    const { id: promoted } = await revise(
      userA,
      successor(note, { doneWhen: PR, dueAt: DUE.toISOString() }),
      ACTOR,
    )
    expect(await row(promoted)).toEqual({ done_when: PR, due_at: DUE })
  })

  it("rejects another tenant's id and leaves the predecessor live", async () => {
    const { id: foreign } = await remember(userB, memory('commitment'), ACTOR)
    const { id: first } = await remember(userA, memory('commitment', { doneWhen: PR }), ACTOR)
    await expect(
      revise(userA, successor(first, { doneWhen: foreign }), ACTOR),
    ).rejects.toBeInstanceOf(DoneWhenTargetNotFoundError)
    const live = await ownerPool.query('SELECT valid_to FROM memories WHERE id = $1', [first])
    expect(live.rows[0].valid_to).toBeNull()
    expect((await row(first))?.done_when).toBe(PR)
  })

  it('rejects a value on a non-commitment successor and accepts null there', async () => {
    const { id: note } = await remember(userA, memory('note'), ACTOR)
    await expect(
      revise(userA, memory('note', { predecessorId: note, dueAt: DUE.toISOString() }), ACTOR),
    ).rejects.toMatchObject(SCHEMA_REJECTION)
    await expect(
      revise(userA, memory('note', { predecessorId: note, doneWhen: null }), ACTOR),
    ).resolves.toMatchObject({ id: expect.any(String) })
  })
})

describe('reading doneWhen (issue #662)', () => {
  it('briefing returns it on open and overdue items, null when none was set', async () => {
    const past = new Date(Date.now() - 60_000).toISOString()
    const { id: dated } = await remember(
      userA,
      memory('commitment', { doneWhen: PR, dueAt: past }),
      ACTOR,
    )
    const { id: plain } = await remember(userA, memory('commitment'), ACTOR)
    const result = await briefing(userA, {
      selector: { kind: 'all' },
      mode: 'full',
      now: new Date(),
    })
    const open = new Map(result.commitments.items.map((item) => [item.memoryId, item.doneWhen]))
    expect(open.get(dated)).toBe(PR)
    expect(open.get(plain)).toBeNull()
    expect(result.overdue.items.find((item) => item.memoryId === dated)?.doneWhen).toBe(PR)
  })

  it('the batch and detail reads carry it with the commitment row only', async () => {
    const { id: target } = await remember(userA, memory('blocker'), ACTOR)
    const { id: pointed } = await remember(userA, memory('commitment', { doneWhen: target }), ACTOR)
    const { id: none } = await remember(userA, memory('commitment'), ACTOR)
    const { memories } = await getMemoriesByIds(userA, [pointed, none, target])
    const byId = new Map(memories.map((row) => [row.id, row]))
    expect(byId.get(pointed)?.doneWhen).toBe(target)
    expect(byId.get(none)?.doneWhen).toBeNull()
    expect(byId.get(target)?.commitmentStatus ?? null).toBeNull()
    expect(byId.get(target)?.doneWhen ?? null).toBeNull()
    expect((await getMemoryById(userA, pointed)).doneWhen).toBe(target)
  })
})
