// SPDX-License-Identifier: Apache-2.0
// briefing output V6 (issue #662, criteria 11 and 12): `pendingProposals` is
// required and bounded, `pendingResolution` rides overdue items only, and the
// shipped V5 stays byte-identical.
import { describe, expect, it } from 'vitest'
import {
  briefingToolOutputV5Schema,
  briefingToolOutputV6Schema,
  MAX_PENDING_PROPOSAL_COUNT,
} from '../src/index.js'

const PR = 'https://github.com/B3dmar/3ngram/pull/660'
const empty = { count: 0, items: [], hasMore: false }
const item = (extra: Record<string, unknown> = {}) => ({
  id: '01a28082-428b-7a6e-ac2e-28aa00c849d4',
  memoryId: '01a28082-428b-7a6e-ac2e-28aa00c849d5',
  topic: 'ship the evidence check',
  status: 'open',
  dueAt: '2026-06-01T00:00:00.000Z',
  overdue: true,
  owner: null,
  doneWhen: PR,
  scope: 'work',
  project: null,
  ...extra,
})
const pendingResolution = {
  reference: PR,
  observedState: 'merged',
  observedAt: '2026-06-05T18:22:15.000Z',
}
const briefing = (extra: Record<string, unknown> = {}) => ({
  selector: { kind: 'all' },
  mode: 'brief',
  generatedAt: '2026-06-06T00:00:00.000Z',
  pendingProposals: { edge: 0, fact: 2, resolution: 1, retention: 0 },
  commitments: empty,
  overdue: { count: 1, items: [item({ pendingResolution })], hasMore: false },
  ...extra,
})

describe('briefingToolOutputV6Schema', () => {
  it('accepts pendingProposals and an overdue item with pendingResolution', () => {
    expect(briefingToolOutputV6Schema.safeParse(briefing()).success).toBe(true)
    // An erased reference reads back null.
    const erased = { ...pendingResolution, reference: null }
    expect(
      briefingToolOutputV6Schema.safeParse(
        briefing({
          overdue: { count: 1, items: [item({ pendingResolution: erased })], hasMore: false },
        }),
      ).success,
    ).toBe(true)
  })

  it('requires pendingProposals with every kind, bounded at the cap', () => {
    const { pendingProposals: _omitted, ...without } = briefing()
    expect(briefingToolOutputV6Schema.safeParse(without).success).toBe(false)
    for (const pendingProposals of [
      { edge: 0, fact: 0, resolution: 0 },
      { edge: 0, fact: 0, resolution: 0, retention: MAX_PENDING_PROPOSAL_COUNT + 1 },
      { edge: -1, fact: 0, resolution: 0, retention: 0 },
      { edge: 0, fact: 0, resolution: 0, retention: 0, closer: 1 },
    ]) {
      expect(briefingToolOutputV6Schema.safeParse(briefing({ pendingProposals })).success).toBe(
        false,
      )
    }
  })

  it('carries pendingResolution on overdue items only, with a done state', () => {
    const onOpen = briefing({
      commitments: { count: 1, items: [item({ pendingResolution })], hasMore: false },
    })
    expect(briefingToolOutputV6Schema.safeParse(onOpen).success).toBe(false)
    const notDone = { ...pendingResolution, observedState: 'closed' }
    expect(
      briefingToolOutputV6Schema.safeParse(
        briefing({
          overdue: { count: 1, items: [item({ pendingResolution: notDone })], hasMore: false },
        }),
      ).success,
    ).toBe(false)
  })

  it('keeps the section refinements and leaves V5 byte-identical', () => {
    expect(
      briefingToolOutputV6Schema.safeParse(
        briefing({ overdue: { count: 0, items: [item()], hasMore: false } }),
      ).success,
    ).toBe(false)
    expect(briefingToolOutputV5Schema.safeParse(briefing()).success).toBe(false)
    const { pendingProposals: _p, ...v5 } = briefing({
      overdue: { count: 1, items: [item()], hasMore: false },
    })
    expect(briefingToolOutputV5Schema.safeParse(v5).success).toBe(true)
  })
})
