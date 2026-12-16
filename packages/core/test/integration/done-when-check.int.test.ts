// SPDX-License-Identifier: Apache-2.0
// Integration — the commitments a local evidence check reads (issue #662,
// criterion 8), against the real runtime role:
//
//   - only open and waiting commitments with a doneWhen, riding a live memory,
//     of this tenant;
//   - oldest updated_at first, then id, at full database precision;
//   - keyset pages: walking nextCursor visits every commitment exactly once, and
//     the last page has no cursor;
//   - a cursor that names no checkable commitment of this tenant's (resolved
//     since, another tenant's, or unknown) starts again from the oldest.
import { closeDb } from '@3ngram/db'
import { type ActorKind, doneWhenCheckResponseSchema } from '@3ngram/schema'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  closePools,
  ownerPool,
  resetDomainTables,
  seedUser,
} from '../../../db/test/integration/helpers.js'
import { listCommitmentsToCheck } from '../../src/read/done-when-check.js'
import { remember } from '../../src/write/remember.js'

const ACTOR: ActorKind = 'user_api'
const PR = 'https://github.com/B3dmar/3ngram/pull/660'

let userA: string
let userB: string
let counter = 0

beforeAll(async () => {
  userA = await seedUser(`done-when-check-a-${crypto.randomUUID()}@test.local`)
  userB = await seedUser(`done-when-check-b-${crypto.randomUUID()}@test.local`)
})
beforeEach(resetDomainTables)
afterAll(async () => {
  await resetDomainTables()
  await closeDb()
  await closePools()
})

/** A commitment with the given doneWhen, its row's updated_at set exactly. */
async function commitment(
  userId: string,
  updatedAt: string,
  doneWhen: string | null = PR,
): Promise<{ id: string; memoryId: string }> {
  const { id: memoryId } = await remember(
    userId,
    {
      memoryType: 'commitment',
      topic: 'check',
      content: `check fixture ${++counter}`,
      ...(doneWhen === null ? {} : { doneWhen }),
    },
    ACTOR,
  )
  const row = await ownerPool.query<{ id: string }>(
    'UPDATE commitments SET updated_at = $1::timestamptz WHERE memory_id = $2 RETURNING id',
    [updatedAt, memoryId],
  )
  return { id: row.rows[0]?.id as string, memoryId }
}

async function read(userId: string, query: { cursor?: string; limit?: number } = {}) {
  const page = await listCommitmentsToCheck(userId, { limit: 25, ...query })
  return doneWhenCheckResponseSchema.parse(page)
}

describe('commitments to check (issue #662)', () => {
  it("lists only open and waiting commitments with a doneWhen on a live memory, this tenant's", async () => {
    const open = await commitment(userA, '2026-12-01T00:00:00Z')
    const waiting = await commitment(userA, '2026-12-02T00:00:00Z')
    await ownerPool.query("UPDATE commitments SET status = 'waiting' WHERE id = $1", [waiting.id])
    await commitment(userA, '2026-12-03T00:00:00Z', null)
    for (const status of ['resolved', 'expired']) {
      const settled = await commitment(userA, '2026-12-04T00:00:00Z')
      await ownerPool.query('UPDATE commitments SET status = $1 WHERE id = $2', [
        status,
        settled.id,
      ])
    }
    const archived = await commitment(userA, '2026-12-05T00:00:00Z')
    await ownerPool.query("UPDATE memories SET status = 'archived' WHERE id = $1", [
      archived.memoryId,
    ])
    const closed = await commitment(userA, '2026-12-06T00:00:00Z')
    await ownerPool.query('UPDATE memories SET valid_to = now() WHERE id = $1', [closed.memoryId])
    await commitment(userB, '2026-11-01T00:00:00Z')

    const page = await read(userA)
    expect(page.commitments.map((c) => [c.id, c.memoryId, c.status, c.doneWhen])).toEqual([
      [open.id, open.memoryId, 'open', PR],
      [waiting.id, waiting.memoryId, 'waiting', PR],
    ])
    expect(page.commitments[0]?.updatedAt).toBe('2026-12-01T00:00:00.000Z')
    expect(page).toMatchObject({ hasMore: false, nextCursor: null })
  })

  it('walks every commitment exactly once, oldest first, at full timestamp precision', async () => {
    // Two rows a few microseconds apart (the same millisecond) and two rows
    // with the same instant, ordered by id.
    const made = [
      await commitment(userA, '2026-12-01T00:00:00.123789Z'),
      await commitment(userA, '2026-12-01T00:00:00.123456Z'),
      await commitment(userA, '2026-12-02T00:00:00Z'),
      await commitment(userA, '2026-12-02T00:00:00Z'),
      await commitment(userA, '2026-12-03T00:00:00Z'),
    ]
    const sameInstant = [made[2]?.id, made[3]?.id].sort() as string[]
    const expected = [made[1]?.id, made[0]?.id, ...sameInstant, made[4]?.id]

    const seen: string[] = []
    let cursor: string | undefined
    for (let pages = 0; pages < 10; pages++) {
      const page = await read(userA, { limit: 1, ...(cursor === undefined ? {} : { cursor }) })
      seen.push(...page.commitments.map((c) => c.id))
      if (!page.hasMore) {
        expect(page.nextCursor).toBeNull()
        break
      }
      cursor = page.nextCursor ?? undefined
    }
    expect(seen).toEqual(expected)
  })

  it('starts from the oldest when the cursor names nothing checkable of this tenant', async () => {
    const first = await commitment(userA, '2026-12-01T00:00:00Z')
    const second = await commitment(userA, '2026-12-02T00:00:00Z')
    await commitment(userA, '2026-12-03T00:00:00Z')
    const foreign = await commitment(userB, '2026-12-01T12:00:00Z')

    const page = await read(userA, { limit: 2 })
    expect(page.commitments.map((c) => c.id)).toEqual([first.id, second.id])
    expect(page.nextCursor).toBe(second.id)

    // The cursor's commitment is resolved before the next run.
    await ownerPool.query("UPDATE commitments SET status = 'resolved' WHERE id = $1", [second.id])
    for (const cursor of [second.id, foreign.id, crypto.randomUUID()]) {
      const restarted = await read(userA, { cursor, limit: 1 })
      expect(restarted.commitments.map((c) => c.id)).toEqual([first.id])
    }
  })
})
