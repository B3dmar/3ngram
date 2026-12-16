// SPDX-License-Identifier: Apache-2.0
// Integration — the commitments a local evidence check reads (issue #662,
// criterion 8), against the real runtime role:
//
//   - only open and waiting commitments with a doneWhen, riding a live memory,
//     of this tenant;
//   - oldest updated_at first, then id, at full database precision;
//   - keyset pages: walking nextCursor visits every commitment exactly once, and
//     the last page has no cursor;
//   - the cursor is a position: a page continues after it even when the
//     cursor's commitment changed since, and a position past the end is an
//     empty last page.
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

async function read(userId: string, query: { cursor?: string | undefined; limit?: number } = {}) {
  const { cursor, limit = 25 } = query
  const page = await listCommitmentsToCheck(userId, {
    limit,
    ...(cursor === undefined ? {} : { cursor }),
  })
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

  it('continues after the position even when the cursor commitment changed since', async () => {
    const a = await commitment(userA, '2026-12-01T00:00:00Z')
    const b = await commitment(userA, '2026-12-02T00:00:00Z')
    const c = await commitment(userA, '2026-12-03T00:00:00Z')
    const d = await commitment(userA, '2026-12-04T00:00:00Z')
    await commitment(userB, '2026-12-02T12:00:00Z')

    const first = await read(userA, { limit: 2 })
    expect(first.commitments.map((x) => x.id)).toEqual([a.id, b.id])
    expect(first.nextCursor).toBe(`2026-12-02T00:00:00.000000Z_${b.id}`)

    // Between runs the cursor's commitment moves to waiting, which bumps it.
    await ownerPool.query(
      "UPDATE commitments SET status = 'waiting', updated_at = '2026-12-10T00:00:00Z' WHERE id = $1",
      [b.id],
    )
    const second = await read(userA, { cursor: first.nextCursor ?? undefined, limit: 2 })
    expect(second.commitments.map((x) => x.id)).toEqual([c.id, d.id])
    const third = await read(userA, { cursor: second.nextCursor ?? undefined, limit: 2 })
    expect(third.commitments.map((x) => x.id)).toEqual([b.id])
    expect(third).toMatchObject({ hasMore: false, nextCursor: null })

    const past = await read(userA, { cursor: `2027-01-01T00:00:00.000000Z_${a.id}` })
    expect(past).toEqual({ commitments: [], hasMore: false, nextCursor: null })
  })
})
