// SPDX-License-Identifier: Apache-2.0
// Integration — the archived-match count (issue #607) against the real runtime
// role: what counts, when it is reported, and that it never changes the hits.
import { closeDb } from '@3ngram/db'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  closePools,
  ownerPool,
  resetDomainTables,
  seedUser,
} from '../../../db/test/integration/helpers.js'
import type { RetrievalPolicy } from '../../src/read/retrieval-policy.js'
import { search, searchDashboardPage } from '../../src/read/search.js'

const source = { queryEmbedding: [1, ...new Array<number>(1535).fill(0)] }
const QUERY = 'zebra'
const off = { mode: 'off' } as const
const counting = { retrievalPolicy: off, archivedMatchCount: true }

let userId: string
let otherId: string
let next = 0

async function seed(
  n: number,
  row: {
    user?: string
    status?: string
    type?: string
    scope?: string
    project?: string
    text?: string
  } = {},
): Promise<void> {
  for (let i = 0; i < n; i++) {
    const text = `${row.text ?? 'zebra'} row ${next++}`
    await ownerPool.query(
      `INSERT INTO memories (user_id, memory_type, topic, content, scope, project, status, content_hash, embedding)
       VALUES ($1, $2, $3, $3, $4, $5, $6, encode(sha256($7::bytea), 'hex'), $8::vector)`,
      [
        row.user ?? userId,
        row.type ?? 'note',
        text,
        row.scope ?? 'work',
        row.project ?? 'a',
        row.status ?? 'active',
        text,
        JSON.stringify(source.queryEmbedding),
      ],
    )
  }
}

const archived = { status: 'archived' }

beforeAll(async () => {
  userId = await seedUser('archived-matches@test.local')
  otherId = await seedUser('archived-matches-other@test.local')
})
beforeEach(resetDomainTables)
afterAll(async () => {
  await resetDomainTables()
  await closeDb()
  await closePools()
})

describe('archived-match count (#607)', () => {
  it('counts full-text matches among archived rows of this tenant only', async () => {
    await seed(2)
    await seed(3, archived)
    await seed(2, { ...archived, text: 'walrus' })
    await seed(4, { ...archived, user: otherId })
    const result = await search(userId, QUERY, source, counting)
    expect(result.archivedMatches).toEqual({ count: 3, capped: false })
    expect(result.hits).toHaveLength(2)
    const none = await search(userId, 'narwhal', source, counting)
    expect(none.archivedMatches).toEqual({ count: 0, capped: false })
  })

  it('tells exactly 20 from more than 20', async () => {
    await seed(20, archived)
    const exact = await search(userId, QUERY, source, counting)
    expect(exact.archivedMatches).toEqual({ count: 20, capped: false })
    await seed(1, archived)
    const over = await search(userId, QUERY, source, counting)
    expect(over.archivedMatches).toEqual({ count: 20, capped: true })
  })

  it('applies the search filters and the default-scope policy', async () => {
    await seed(1, archived)
    await seed(2, { ...archived, scope: 'personal' })
    await seed(3, { ...archived, type: 'decision' })
    await seed(4, { ...archived, project: 'b' })
    const count = async (filters: object, policy: RetrievalPolicy = off) => {
      const opts = { filters, retrievalPolicy: policy, archivedMatchCount: true }
      return (await search(userId, QUERY, source, opts)).archivedMatches?.count
    }
    expect(await count({})).toBe(10)
    expect(await count({}, { mode: 'default', defaultScope: 'personal' })).toBe(2)
    expect(await count({ memoryTypes: ['decision'] })).toBe(3)
    expect(await count({ memoryType: 'note' })).toBe(7)
    expect(await count({ project: 'b' })).toBe(4)
    expect(await count({ recordedAfter: new Date(Date.now() + 60_000) })).toBe(0)
    expect(await count({ recordedBefore: new Date(Date.now() + 60_000) })).toBe(10)
  })

  it('is absent unless asked for, and with status, asOf or a cursor', async () => {
    await seed(2)
    await seed(2, archived)
    const omitted = [
      { retrievalPolicy: off },
      { ...counting, filters: { status: 'active' } },
      { ...counting, filters: { status: 'archived' } },
      { ...counting, filters: { asOf: { validAt: new Date() } } },
      { ...counting, cursor: { score: 9, id: '00000000-0000-0000-0000-000000000000' } },
    ]
    for (const opts of omitted) {
      expect(await search(userId, QUERY, source, opts)).not.toHaveProperty('archivedMatches')
    }
    const first = await searchDashboardPage(userId, QUERY, source, {
      limit: 1,
      archivedMatchCount: true,
    })
    expect(first.archivedMatches).toEqual({ count: 2, capped: false })
    const second = await searchDashboardPage(userId, QUERY, source, {
      limit: 1,
      archivedMatchCount: true,
      frozen: { ...first.frozen, off: first.nextOffset },
    })
    expect(second.hits).toHaveLength(1)
    expect(second).not.toHaveProperty('archivedMatches')
    const restarted = await searchDashboardPage(userId, QUERY, source, {
      archivedMatchCount: true,
      retrievalPolicy: { mode: 'default', defaultScope: 'work' },
      frozen: { ...first.frozen, off: first.nextOffset },
    })
    expect(restarted).not.toHaveProperty('archivedMatches')
  })

  it('leaves hits and their order unchanged', async () => {
    await seed(4)
    const before = await search(userId, QUERY, source, { retrievalPolicy: off })
    await seed(3, archived)
    const after = await search(userId, QUERY, source, counting)
    const ids = (result: typeof before) => result.hits.map((hit) => hit.id)
    expect(ids(after)).toEqual(ids(before))
    expect(after.archivedMatches).toEqual({ count: 3, capped: false })
  })
})
