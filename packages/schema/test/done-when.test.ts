// SPDX-License-Identifier: Apache-2.0
// The doneWhen value rule (issue #662): exactly one of a GitHub issue/PR URL of
// one shape, or a memory id; and the reference classifier built on it.
import { describe, expect, it } from 'vitest'
import {
  DONE_STATE_BY_REFERENCE_KIND,
  doneWhenSchema,
  evidenceDoneStateSchema,
  MAX_DONE_WHEN_LENGTH,
  parseDoneWhen,
  RESOLUTION_PROPOSAL_FIELDS_BY_SOURCE,
  resolutionProposalSourceSchema,
} from '../src/index.js'

const MEMORY_ID = '01a28037-9507-7714-a2e5-1bec8c724a75'

describe('doneWhenSchema', () => {
  it.each([
    'https://github.com/B3dmar/3ngram/pull/660',
    'https://github.com/B3dmar/3ngram/issues/166',
    'https://github.com/o/.github/issues/1',
    'https://github.com/a-b/repo.name_x/pull/1234567890',
    MEMORY_ID,
  ])('accepts %s', (value) => {
    expect(doneWhenSchema.parse(value)).toBe(value)
  })

  it('lower-cases a memory id so stored references compare equal', () => {
    expect(doneWhenSchema.parse(MEMORY_ID.toUpperCase())).toBe(MEMORY_ID)
  })

  it.each([
    ['another host', 'https://gitlab.com/o/r/issues/1'],
    ['plain http', 'http://github.com/o/r/pull/1'],
    ['a www host', 'https://www.github.com/o/r/pull/1'],
    ['a trailing slash', 'https://github.com/o/r/pull/1/'],
    ['a query', 'https://github.com/o/r/pull/1?x=1'],
    ['a fragment', 'https://github.com/o/r/issues/1#issuecomment-2'],
    ['a commit', 'https://github.com/o/r/commit/abc123'],
    ['a pulls path', 'https://github.com/o/r/pulls/1'],
    ['a repository root', 'https://github.com/o/r'],
    ['number zero', 'https://github.com/o/r/issues/0'],
    ['a dot-only repository', 'https://github.com/o/../issues/1'],
    ['an owner starting with a hyphen', 'https://github.com/-o/r/issues/1'],
    ['free text', 'when the PR merges'],
    ['an empty string', ''],
  ])('rejects %s with one message naming both forms', (_name, value) => {
    const result = doneWhenSchema.safeParse(value)
    expect(result.success).toBe(false)
    expect(result.error?.issues).toHaveLength(1)
    expect(result.error?.issues[0]?.message).toMatch(/GitHub issue or pull request URL.*memory id/)
  })

  it('caps a value at MAX_DONE_WHEN_LENGTH', () => {
    expect(MAX_DONE_WHEN_LENGTH).toBe(300)
    const long = `https://github.com/o/${'r'.repeat(101)}/issues/1`
    expect(doneWhenSchema.safeParse(long).success).toBe(false)
  })
})

describe('parseDoneWhen', () => {
  it('classifies each kind', () => {
    expect(parseDoneWhen('https://github.com/B3dmar/3ngram/pull/660')).toEqual({
      kind: 'github_pull',
      owner: 'B3dmar',
      repo: '3ngram',
      number: 660,
    })
    expect(parseDoneWhen('https://github.com/B3dmar/3ngram/issues/166')).toEqual({
      kind: 'github_issue',
      owner: 'B3dmar',
      repo: '3ngram',
      number: 166,
    })
    expect(parseDoneWhen(MEMORY_ID)).toEqual({ kind: 'memory', memoryId: MEMORY_ID })
  })

  it('returns null for a value the rule refuses', () => {
    expect(parseDoneWhen('https://github.com/o/r/commit/abc')).toBeNull()
    expect(parseDoneWhen('not a reference')).toBeNull()
  })
})

describe('evidence enums', () => {
  it('pairs each reference kind with exactly one done state', () => {
    expect(DONE_STATE_BY_REFERENCE_KIND).toEqual({
      github_pull: 'merged',
      github_issue: 'completed',
      memory: 'resolved',
    })
    expect(new Set(Object.values(DONE_STATE_BY_REFERENCE_KIND))).toEqual(
      new Set(evidenceDoneStateSchema.options),
    )
  })

  it('maps every proposal column for every source', () => {
    for (const requirements of Object.values(RESOLUTION_PROPOSAL_FIELDS_BY_SOURCE)) {
      expect(Object.keys(requirements).sort()).toEqual(
        [...resolutionProposalSourceSchema.options].sort(),
      )
    }
  })
})
