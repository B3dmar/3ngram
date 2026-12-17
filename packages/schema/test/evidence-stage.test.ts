// SPDX-License-Identifier: Apache-2.0
// The evidence staging route's contract (issue #662, criteria 5 and 6): the
// body binds each reference kind to its one done state, the response says what
// the route did, and the refusal text names no content.
import { describe, expect, it } from 'vitest'
import {
  EVIDENCE_OBSERVED_AT_MAX_SKEW_MS,
  evidenceRefusalSchema,
  evidenceRefusalText,
  MAX_REST_ERROR_DETAIL_LENGTH,
  stageEvidenceProposalBodySchema,
  stageEvidenceProposalResponseSchema,
} from '../src/index.js'

const MEMORY_ID = '01a28082-428b-7a6e-ac2e-28aa00c849d4'
const TARGET_ID = '01a28082-428b-7a6e-ac2e-28aa00c849d5'
const PR = 'https://github.com/B3dmar/3ngram/pull/660'
const ISSUE = 'https://github.com/B3dmar/3ngram/issues/166'
const AT = '2026-12-16T18:22:15Z'

const body = (reference: string, observedState: string, extra: Record<string, unknown> = {}) => ({
  memoryId: MEMORY_ID,
  reference,
  observedState,
  observedAt: AT,
  ...extra,
})

describe('stageEvidenceProposalBodySchema', () => {
  it('accepts each reference kind with its own done state', () => {
    for (const [reference, state] of [
      [PR, 'merged'],
      [ISSUE, 'completed'],
      [TARGET_ID, 'resolved'],
    ] as const) {
      expect(stageEvidenceProposalBodySchema.parse(body(reference, state))).toEqual(
        body(reference, state),
      )
    }
  })

  it("rejects a done state that is not the reference kind's", () => {
    for (const [reference, state] of [
      [PR, 'completed'],
      [ISSUE, 'merged'],
      [TARGET_ID, 'merged'],
      [PR, 'resolved'],
    ] as const) {
      const result = stageEvidenceProposalBodySchema.safeParse(body(reference, state))
      expect(result.success).toBe(false)
      expect(result.error?.issues[0]?.path).toEqual(['observedState'])
    }
  })

  it('rejects a state that is not done, a malformed reference, an unknown key and sub-ms time', () => {
    for (const bad of [
      body(PR, 'closed'),
      body('https://github.com/B3dmar/3ngram/pull/660/files', 'merged'),
      body('https://gitlab.com/o/r/issues/1', 'completed'),
      body(PR, 'merged', { probability: 0.9 }),
      body(PR, 'merged', { observedAt: '2026-12-16T18:22:15.1234Z' }),
      body(PR, 'merged', { observedAt: '2026-12-16T18:22:15+01:00' }),
      body(PR, 'merged', { memoryId: 'not-a-uuid' }),
    ]) {
      expect(stageEvidenceProposalBodySchema.safeParse(bad).success).toBe(false)
    }
    expect(
      stageEvidenceProposalBodySchema.safeParse(
        body(PR, 'merged', { observedAt: '2026-12-16T18:22:15.123Z' }),
      ).success,
    ).toBe(true)
  })

  it('allows five minutes of skew', () => {
    expect(EVIDENCE_OBSERVED_AT_MAX_SKEW_MS).toBe(300_000)
  })
})

describe('stageEvidenceProposalResponseSchema', () => {
  const evidence = {
    id: TARGET_ID,
    memoryId: MEMORY_ID,
    source: 'evidence',
    evidenceReference: PR,
    evidenceState: 'merged',
    evidenceObservedAt: '2026-12-16T18:22:15.000Z',
    status: 'proposed',
    decidedAt: null,
    createdAt: '2026-12-16T18:23:00.000Z',
  } as const
  const closer = {
    id: TARGET_ID,
    memoryId: MEMORY_ID,
    source: 'closer',
    sessionRunId: MEMORY_ID,
    probability: 0.7,
    status: 'proposed',
    decidedAt: null,
    createdAt: '2026-12-16T18:23:00.000Z',
  } as const

  it('carries an evidence proposal when staged or decided, either source when pending', () => {
    for (const outcome of ['staged', 'pending', 'decided'] as const) {
      expect(
        stageEvidenceProposalResponseSchema.safeParse({ outcome, proposal: evidence }).success,
      ).toBe(true)
    }
    expect(
      stageEvidenceProposalResponseSchema.safeParse({ outcome: 'pending', proposal: closer })
        .success,
    ).toBe(true)
    for (const outcome of ['staged', 'decided'] as const) {
      expect(
        stageEvidenceProposalResponseSchema.safeParse({ outcome, proposal: closer }).success,
      ).toBe(false)
    }
  })
})

describe('evidenceRefusalText', () => {
  it('is fixed text within the REST detail bound, naming only a successor id', () => {
    const successor = '01a28082-428b-7a6e-ac2e-28aa00c849d6'
    for (const code of evidenceRefusalSchema.options) {
      const text = evidenceRefusalText(code, successor)
      expect(text.length).toBeLessThanOrEqual(MAX_REST_ERROR_DETAIL_LENGTH)
      expect(text.includes(successor)).toBe(code === 'target_superseded')
    }
    expect(evidenceRefusalText('target_superseded')).not.toContain('undefined')
  })
})
