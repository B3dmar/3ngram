// SPDX-License-Identifier: Apache-2.0
// Unit — `review_proposals` V5 (issue #662, criterion 10): resolution records
// of both sources, V4's refinements carried, V4 byte-identical, and the reason
// an accepted evidence proposal records.
import { describe, expect, it } from 'vitest'
import {
  evidenceResolutionReason,
  reviewProposalsOutputV4Schema,
  reviewProposalsOutputV5Schema,
} from '../src/index.js'

const AT = '2026-12-16T09:30:00.000Z'
const base = {
  id: '01890b6e-0000-7000-8000-000000000001',
  memoryId: '01890b6e-0000-7000-8000-000000000002',
  status: 'proposed',
  decidedAt: null,
  createdAt: AT,
}
const closer = {
  ...base,
  source: 'closer',
  sessionRunId: '01890b6e-0000-7000-8000-000000000003',
  probability: 0.6,
}
const evidence = {
  ...base,
  source: 'evidence',
  evidenceReference: 'https://github.com/B3dmar/3ngram/pull/660',
  evidenceState: 'merged',
  evidenceObservedAt: AT,
}
const counts = (resolution: number) => ({ edge: 0, fact: 0, resolution, retention: 0 })
const list = (records: unknown[], resolution = records.length) => ({
  action: 'list',
  proposals: [],
  count: 0,
  resolutionProposals: records,
  counts: counts(resolution),
  totals: counts(resolution),
  hasMore: false,
})

describe('review_proposals output V5 (issue #662)', () => {
  it('lists closer and evidence resolution records side by side', () => {
    const parsed = reviewProposalsOutputV5Schema.parse(list([closer, evidence]))
    if (parsed.action !== 'list') throw new Error('expected list')
    expect(parsed.resolutionProposals?.map((record) => record.source)).toEqual([
      'closer',
      'evidence',
    ])
  })

  it('holds each source to its own fields', () => {
    for (const record of [
      { ...evidence, sessionRunId: closer.sessionRunId },
      { ...evidence, probability: 0.9 },
      { ...evidence, evidenceState: 'closed' },
      { ...evidence, evidenceObservedAt: null },
      { ...closer, evidenceState: 'merged' },
      { ...closer, sessionRunId: null },
    ]) {
      expect(reviewProposalsOutputV5Schema.safeParse(list([record])).success).toBe(false)
    }
  })

  it("keeps V4's list refinements: counts match, an empty kind is omitted", () => {
    expect(reviewProposalsOutputV5Schema.safeParse(list([closer, evidence], 1)).success).toBe(false)
    expect(reviewProposalsOutputV5Schema.safeParse(list([], 0)).success).toBe(false)
  })

  it('carries an evidence record on both resolution decisions, with the same literals', () => {
    const decided = { ...evidence, status: 'applied', decidedAt: AT }
    expect(
      reviewProposalsOutputV5Schema.parse({
        action: 'applied_resolution',
        proposal: decided,
        commitmentId: base.id,
        commitmentStatus: 'resolved',
      }).action,
    ).toBe('applied_resolution')
    expect(
      reviewProposalsOutputV5Schema.parse({
        action: 'rejected_resolution',
        proposal: { ...decided, status: 'rejected' },
      }).action,
    ).toBe('rejected_resolution')
    expect(
      reviewProposalsOutputV5Schema.options.map((option) => option.shape.action.value),
    ).toEqual(reviewProposalsOutputV4Schema.options.map((option) => option.shape.action.value))
  })

  it('the SHIPPED V4 stays byte-identical: no evidence record, no source key', () => {
    const { source: _source, ...shipped } = closer
    expect(reviewProposalsOutputV4Schema.safeParse(list([shipped])).success).toBe(true)
    expect(reviewProposalsOutputV4Schema.safeParse(list([closer])).success).toBe(false)
    expect(reviewProposalsOutputV4Schema.safeParse(list([evidence])).success).toBe(false)
  })
})

describe('evidenceResolutionReason (issue #662)', () => {
  it('names the reference, the observed state and the UTC day', () => {
    const late = new Date('2026-12-16T23:59:59.999Z')
    expect(
      evidenceResolutionReason('https://github.com/B3dmar/3ngram/pull/660', 'merged', late),
    ).toBe('PR B3dmar/3ngram#660 merged 2026-12-16')
    expect(
      evidenceResolutionReason('https://github.com/B3dmar/3ngram/issues/166', 'completed', late),
    ).toBe('Issue B3dmar/3ngram#166 completed 2026-12-16')
    expect(evidenceResolutionReason(base.memoryId, 'resolved', late)).toBe(
      `Memory ${base.memoryId} resolved 2026-12-16`,
    )
  })

  it('stays within the resolution reason bound at the longest reference', () => {
    const longest = `https://github.com/${'o'.repeat(39)}/${'r'.repeat(100)}/issues/9999999999`
    const reason = evidenceResolutionReason(longest, 'completed', new Date(AT))
    expect(reason?.length).toBeLessThanOrEqual(200)
  })

  it('records nothing for a cleared or unparseable reference', () => {
    expect(evidenceResolutionReason(null, 'merged', new Date(AT))).toBeNull()
    expect(evidenceResolutionReason('not a reference', 'merged', new Date(AT))).toBeNull()
  })
})
