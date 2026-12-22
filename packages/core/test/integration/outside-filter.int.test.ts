// SPDX-License-Identifier: Apache-2.0
// Integration — the outside-filter pointer (issue #768) through
// searchDashboardPage against the real runtime role: off by default, never
// alters the page, never crosses scope or tenant, first page only.
import { closeDb } from '@3ngram/db'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  closePools,
  ownerPool,
  resetDomainTables,
  seedUser,
} from '../../../db/test/integration/helpers.js'
import { searchDashboardPage } from '../../src/read/search.js'

const DIMENSIONS = 1536
/** Unit vector whose cosine with the query vector is exactly `cosine`. */
function vectorAt(cosine: number): number[] {
  const vector = new Array<number>(DIMENSIONS).fill(0)
  vector[0] = cosine
  vector[1] = Math.sqrt(1 - cosine * cosine)
  return vector
}
const source = { queryEmbedding: vectorAt(1) }
const QUERY = 'zebra yacht quilt'

let userId: string
let otherId: string

async function seed(
  topic: string,
  cosine: number,
  row: { user?: string; type?: string; scope?: string; project?: string } = {},
): Promise<string> {
  const result = await ownerPool.query(
    `INSERT INTO memories (user_id, memory_type, topic, content, scope, project, content_hash, embedding)
     VALUES ($1, $2, $3, $3, $4, $5, encode(sha256($6::bytea), 'hex'), $7::vector) RETURNING id`,
    [
      row.user ?? userId,
      row.type ?? 'note',
      topic,
      row.scope ?? 'work',
      row.project ?? 'a',
      topic,
      JSON.stringify(vectorAt(cosine)),
    ],
  )
  return result.rows[0].id
}

const commitments = { memoryType: 'commitment' as const, scope: 'work' }

beforeAll(async () => {
  userId = await seedUser('outside-filter@test.local')
  otherId = await seedUser('outside-filter-other@test.local')
})
beforeEach(resetDomainTables)
afterAll(async () => {
  await resetDomainTables()
  await closeDb()
  await closePools()
})

describe('searchDashboardPage outside-filter pointer (#768)', () => {
  it('names the stronger match without changing the filtered page; off by default', async () => {
    await seed('weak commitment', 0.4, { type: 'commitment' })
    const strong = await seed('strong note', 0.9)
    const off = await searchDashboardPage(userId, QUERY, source, { filters: commitments })
    const on = await searchDashboardPage(userId, QUERY, source, {
      filters: commitments,
      outsideFilterHint: true,
    })
    expect(off).not.toHaveProperty('outsideFilter')
    const { outsideFilter, ...page } = on
    expect(page).toEqual(off)
    expect(outsideFilter?.id).toBe(strong)
  })

  it('never crosses an explicit or policy-applied scope, or the tenant', async () => {
    await seed('weak commitment', 0.4, { type: 'commitment' })
    await seed('private note', 0.95, { scope: 'personal' })
    await seed('other tenant note', 0.99, { user: otherId })
    const explicit = await searchDashboardPage(userId, QUERY, source, {
      filters: commitments,
      outsideFilterHint: true,
    })
    const policy = await searchDashboardPage(userId, QUERY, source, {
      filters: { memoryType: 'commitment' },
      retrievalPolicy: { mode: 'default', defaultScope: 'work' },
      outsideFilterHint: true,
    })
    expect(policy.appliedScope).toBe('work')
    expect(explicit).not.toHaveProperty('outsideFilter')
    expect(policy).not.toHaveProperty('outsideFilter')
  })

  it('gives no pointer when the filter matches nothing', async () => {
    await seed('strong note', 0.9)
    const page = await searchDashboardPage(userId, QUERY, source, {
      filters: commitments,
      outsideFilterHint: true,
    })
    expect(page.hits).toHaveLength(0)
    expect(page).not.toHaveProperty('outsideFilter')
  })

  it('skips a closed memory that has no revision edge (an imported row)', async () => {
    await seed('weak commitment', 0.4, { type: 'commitment' })
    const closed = await seed('expired note', 0.95)
    const current = await seed('current note', 0.8)
    await ownerPool.query(
      `UPDATE memories SET valid_from = now() - interval '2 days', valid_to = now() - interval '1 day' WHERE id = $1`,
      [closed],
    )
    const page = await searchDashboardPage(userId, QUERY, source, {
      filters: commitments,
      outsideFilterHint: true,
    })
    expect(page.outsideFilter?.id).toBe(current)
  })

  it('finds a match in another project, and is absent on a continuation page', async () => {
    for (const n of [1, 2, 3]) await seed(`weak ${n}`, 0.3 + n / 100)
    const strong = await seed('strong elsewhere', 0.9, { project: 'b' })
    const opts = { limit: 1, filters: { project: 'a' }, outsideFilterHint: true }
    const first = await searchDashboardPage(userId, QUERY, source, opts)
    expect(first.outsideFilter?.id).toBe(strong)
    const next = await searchDashboardPage(userId, QUERY, source, {
      ...opts,
      frozen: { ...first.frozen, off: first.nextOffset },
    })
    expect(next.hits).toHaveLength(1)
    expect(next).not.toHaveProperty('outsideFilter')
  })
})
