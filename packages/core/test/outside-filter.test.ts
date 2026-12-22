// SPDX-License-Identifier: Apache-2.0
// Unit — the outside-filter pointer policy (issue #768).
import type { SearchHit } from '@3ngram/db'
import { describe, expect, it } from 'vitest'
import { pickOutsideFilterHit, relaxTypeAndProject } from '../src/read/outside-filter.js'

const hit = (overrides: Partial<SearchHit>): SearchHit => ({
  id: 'x',
  memoryType: 'note',
  topic: 't',
  content: 'c',
  score: 0.8,
  scope: 'work',
  project: 'a',
  superseded: false,
  ...overrides,
})

describe('relaxTypeAndProject', () => {
  it('drops type and project only, keeping scope, status and time filters', () => {
    const recordedAfter = new Date('2026-01-01T00:00:00Z')
    const kept = { scope: 'work', status: 'archived' as const, recordedAfter }
    expect(relaxTypeAndProject({ ...kept, memoryType: 'note', project: 'a' })).toEqual(kept)
    expect(relaxTypeAndProject({ ...kept, memoryTypes: ['note'] })).toEqual(kept)
  })

  it('returns undefined when neither filter is set', () => {
    expect(relaxTypeAndProject({ scope: 'work' })).toBeUndefined()
  })
})

describe('pickOutsideFilterHit', () => {
  const filters = { memoryTypes: ['commitment', 'blocker'] as ('commitment' | 'blocker')[] }

  it('requires a lead above the margin', () => {
    expect(pickOutsideFilterHit([hit({ score: 0.54 })], filters, 0.5)).toBeUndefined()
    expect(pickOutsideFilterHit([hit({ score: 0.56 })], filters, 0.5)?.score).toBe(0.56)
  })

  it('skips hits inside the filter and superseded hits', () => {
    const inside = hit({ id: 'in', memoryType: 'blocker', score: 0.95 })
    const old = hit({ id: 'old', superseded: true, score: 0.9 })
    const outside = hit({ id: 'out' })
    expect(pickOutsideFilterHit([inside, old, outside], filters, 0.5)?.id).toBe('out')
    expect(pickOutsideFilterHit([inside, old], filters, 0.5)).toBeUndefined()
  })

  it('counts a match in another project as outside', () => {
    const both = { memoryType: 'note' as const, project: 'a' }
    expect(pickOutsideFilterHit([hit({ project: 'b' })], both, 0.5)?.project).toBe('b')
    expect(pickOutsideFilterHit([hit({})], both, 0.5)).toBeUndefined()
  })

  it('does not let a superseded-only or empty page lower the bar below the margin', () => {
    for (const top of [-1.5, undefined]) {
      expect(pickOutsideFilterHit([hit({ score: 0.04 })], filters, top)).toBeUndefined()
      expect(pickOutsideFilterHit([hit({ score: 0.6 })], filters, top)).toBeDefined()
    }
  })
})
