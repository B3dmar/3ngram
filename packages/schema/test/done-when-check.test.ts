// SPDX-License-Identifier: Apache-2.0
// The local evidence check's read (issue #662, criterion 8): a strict, bounded
// query and a page whose cursor agrees with hasMore.
import { describe, expect, it } from 'vitest'
import {
  doneWhenCheckQuerySchema,
  doneWhenCheckResponseSchema,
  MAX_DONE_WHEN_CHECK_BATCH,
} from '../src/index.js'

const ID = '01a28082-428b-7a6e-ac2e-28aa00c849d4'
const CURSOR = `2026-12-16T09:30:00.123456Z_${ID}`
const item = {
  id: ID,
  memoryId: '01a28082-428b-7a6e-ac2e-28aa00c849d5',
  status: 'open',
  doneWhen: 'https://github.com/B3dmar/3ngram/issues/166',
  updatedAt: '2026-12-16T09:30:00.000Z',
}

describe('doneWhenCheckQuerySchema', () => {
  it('defaults the limit to the batch cap and coerces a string limit', () => {
    expect(MAX_DONE_WHEN_CHECK_BATCH).toBe(25)
    expect(doneWhenCheckQuerySchema.parse({})).toEqual({ limit: 25 })
    expect(doneWhenCheckQuerySchema.parse({ cursor: CURSOR, limit: '3' })).toEqual({
      cursor: CURSOR,
      limit: 3,
    })
  })

  it.each([
    { limit: '26' },
    { limit: '0' },
    { limit: ['1', '2'] },
    { cursor: 'nope' },
    { cursor: ID },
    { cursor: `2026-12-16T09:30:00.123Z_${ID}` },
    { cursor: `2026-02-30T09:30:00.123456Z_${ID}` },
    { cursor: `${CURSOR}_${ID}` },
    { cursro: CURSOR },
  ])('rejects %j', (query) => {
    expect(doneWhenCheckQuerySchema.safeParse(query).success).toBe(false)
  })
})

describe('doneWhenCheckResponseSchema', () => {
  it('accepts a last page and a page with its last id as the cursor', () => {
    const last = { commitments: [item], hasMore: false, nextCursor: null }
    expect(doneWhenCheckResponseSchema.safeParse(last).success).toBe(true)
    const more = { commitments: [item], hasMore: true, nextCursor: CURSOR }
    expect(doneWhenCheckResponseSchema.safeParse(more).success).toBe(true)
  })

  it('rejects a cursor that disagrees with hasMore or the last item', () => {
    for (const page of [
      { commitments: [item], hasMore: false, nextCursor: CURSOR },
      { commitments: [item], hasMore: true, nextCursor: null },
      {
        commitments: [item],
        hasMore: true,
        nextCursor: `2026-12-16T09:30:00.123456Z_${item.memoryId}`,
      },
    ]) {
      expect(doneWhenCheckResponseSchema.safeParse(page).success).toBe(false)
    }
  })

  it('rejects a settled status, content, and more than 25 items', () => {
    const page = (commitments: unknown[]) => ({ commitments, hasMore: false, nextCursor: null })
    expect(
      doneWhenCheckResponseSchema.safeParse(page([{ ...item, status: 'resolved' }])).success,
    ).toBe(false)
    expect(doneWhenCheckResponseSchema.safeParse(page([{ ...item, topic: 't' }])).success).toBe(
      false,
    )
    expect(
      doneWhenCheckResponseSchema.safeParse(page(Array.from({ length: 26 }, () => item))).success,
    ).toBe(false)
  })
})
