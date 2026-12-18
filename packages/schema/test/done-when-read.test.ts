// SPDX-License-Identifier: Apache-2.0
// Unit — reading a commitment's doneWhen back (issue #662, criterion 3). Pins
// (1) the composed successors carry the field and keep their bases'
// refinements, (2) the shipped schemas stay byte-identical (they must NOT
// admit it), and (3) the briefing V2 item REQUIRES it, so a server that forgets
// it fails output validation instead of shipping a silent omission.
import { describe, expect, it } from 'vitest'
import {
  briefingToolOutputV4Schema,
  briefingToolOutputV5Schema,
  getMemoriesOutputSchema,
  getMemoriesOutputV2Schema,
  MAX_DONE_WHEN_LENGTH,
  memoryDetailSchema,
  memoryDetailV2Schema,
} from '../src/index.js'

const PR = 'https://github.com/B3dmar/3ngram/pull/660'
const AT = '2026-12-16T00:00:00.000Z'

const commitmentItem = (extra: Record<string, unknown> = {}) => ({
  id: '01890b6e-0000-7000-8000-000000000001',
  memoryId: '01890b6e-0000-7000-8000-000000000002',
  topic: 'ship it',
  status: 'open',
  dueAt: null,
  overdue: false,
  owner: null,
  scope: 'work',
  project: null,
  ...extra,
})

const briefing = (item: Record<string, unknown>, count = 1) => ({
  selector: { kind: 'all' },
  mode: 'brief',
  generatedAt: AT,
  commitments: { count, items: [item], hasMore: count > 1 },
  overdue: { count: 1, items: [item], hasMore: false },
})

const memory = (extra: Record<string, unknown> = {}) => ({
  id: '01890b6e-0000-7000-8000-000000000001',
  memoryType: 'commitment',
  topic: 't',
  content: 'c',
  scope: 'work',
  project: null,
  status: 'active',
  commitmentStatus: 'open',
  tags: [],
  validFrom: AT,
  validTo: null,
  recordedAt: AT,
  ...extra,
})

const batch = (item: Record<string, unknown>, count = 1) => ({
  memories: [{ ...item, contentLength: 1, truncated: false, supersededBy: null }],
  count,
  notFound: [],
})

describe('briefing output V5 (issue #662)', () => {
  it('carries doneWhen on commitment and overdue items, set or null', () => {
    for (const doneWhen of [PR, null]) {
      const parsed = briefingToolOutputV5Schema.parse(briefing(commitmentItem({ doneWhen })))
      expect(parsed.commitments?.items[0]?.doneWhen).toBe(doneWhen)
      expect(parsed.overdue?.items[0]?.doneWhen).toBe(doneWhen)
    }
  })

  it('requires doneWhen on a commitment item and bounds it', () => {
    expect(briefingToolOutputV5Schema.safeParse(briefing(commitmentItem())).success).toBe(false)
    const long = `https://github.com/o/${'r'.repeat(MAX_DONE_WHEN_LENGTH)}/pull/1`
    expect(
      briefingToolOutputV5Schema.safeParse(briefing(commitmentItem({ doneWhen: long }))).success,
    ).toBe(false)
  })

  it("keeps V4's refinements: hasMore consistency and at least one section", () => {
    const drifted = {
      ...briefing(commitmentItem({ doneWhen: PR }), 2),
      commitments: { count: 2, items: [commitmentItem({ doneWhen: PR })], hasMore: false },
    }
    expect(briefingToolOutputV5Schema.safeParse(drifted).success).toBe(false)
    expect(
      briefingToolOutputV5Schema.safeParse({
        selector: { kind: 'all' },
        mode: 'brief',
        generatedAt: AT,
      }).success,
    ).toBe(false)
  })

  it('the SHIPPED V4 stays byte-identical: it must NOT admit the field', () => {
    expect(briefingToolOutputV4Schema.safeParse(briefing(commitmentItem())).success).toBe(true)
    expect(
      briefingToolOutputV4Schema.safeParse(briefing(commitmentItem({ doneWhen: PR }))).success,
    ).toBe(false)
  })
})

describe('get_memories output V2 (issue #662)', () => {
  it('carries doneWhen when set or null, and allows it absent on other types', () => {
    for (const doneWhen of [PR, null]) {
      const parsed = getMemoriesOutputV2Schema.parse(batch(memory({ doneWhen })))
      expect(parsed.memories[0]?.doneWhen).toBe(doneWhen)
    }
    const { commitmentStatus: _status, ...note } = memory({ memoryType: 'note' })
    expect(getMemoriesOutputV2Schema.parse(batch(note)).memories[0]).not.toHaveProperty('doneWhen')
  })

  it("keeps V1's count refinement", () => {
    expect(getMemoriesOutputV2Schema.safeParse(batch(memory({ doneWhen: PR }), 2)).success).toBe(
      false,
    )
  })

  it('the SHIPPED V1 stays byte-identical: it must NOT admit the field', () => {
    expect(getMemoriesOutputSchema.safeParse(batch(memory())).success).toBe(true)
    expect(getMemoriesOutputSchema.safeParse(batch(memory({ doneWhen: PR }))).success).toBe(false)
  })
})

describe('REST memory detail V2 (issue #662)', () => {
  const detail = (extra: Record<string, unknown> = {}) => memory({ createdAt: AT, ...extra })

  it('carries doneWhen when set or null, and the shipped detail does not admit it', () => {
    for (const doneWhen of [PR, null]) {
      expect(memoryDetailV2Schema.parse(detail({ doneWhen })).doneWhen).toBe(doneWhen)
    }
    expect(memoryDetailSchema.safeParse(detail()).success).toBe(true)
    expect(memoryDetailSchema.safeParse(detail({ doneWhen: PR })).success).toBe(false)
  })
})
