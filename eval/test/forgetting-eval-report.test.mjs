// SPDX-License-Identifier: Apache-2.0
// Focused unit tests for the forgetting-eval CLI report formatter.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { formatReport as reexportedFormatReport } from '../src/forgetting-eval.mjs'
import { formatReport } from '../src/forgetting-eval-report.mjs'

function sampleMetrics(overrides = {}) {
  const empty = { proposed: 0, correct: 0, precision: null }
  const split = {
    precision: {
      archive: { proposed: 4, correct: 3, precision: 0.75 },
      supersede: empty,
      combined: { proposed: 4, correct: 3, precision: 0.75 },
      conflict: empty,
      byType: { fact: { archive: { proposed: 4, correct: 3, precision: 0.75 } } },
    },
    keepRate: { stillValid: 0, judged: 0, kept: 0, rate: null },
    falseCollapses: { recurringEpisodic: 2, judged: 2, count: 0, memoryIds: [] },
    ece: { verdicts: 0, value: null, bins: [] },
  }
  return {
    mode: 'fake',
    model: null,
    golden: {
      sha256: '0123456789abcdef0123456789abcdef',
      calibration: false,
      memories: 6,
      labels: 4,
      bySlice: { 'stale-archive': 4 },
    },
    pass: { items: 4, batches: 1, proposed: 4, dismissed: 0, skipped: 0 },
    verdicts: { total: 4, proposed: 4, dismissed: 0, keep: 0 },
    splits: { all: split },
    thresholds: {
      split: 'dev',
      excludedSlices: ['recurring-episodic'],
      archive: [{ threshold: 0.5, proposed: 4, correct: 3, precision: 0.75 }],
      supersede: [{ threshold: 0.5, ...empty }],
      conflict: [{ threshold: 0.5, ...empty }],
    },
    ...overrides,
  }
}

test('forgetting-eval.mjs re-exports formatReport from forgetting-eval-report.mjs', () => {
  assert.equal(reexportedFormatReport, formatReport)
})

test('formatReport formats sweep mode, null fallbacks and selection summary', () => {
  const diagnostic = formatReport(sampleMetrics())
  assert.match(diagnostic, /^forgetting eval \(report-only, not gated\): mode fake, model n\/a$/m)
  assert.match(diagnostic, /threshold sweep on the dev split \(diagnostic only, never a selection/)
  assert.match(
    diagnostic,
    /^all {5}0\.750 \(3\/4\) {3}- {13}0\.750 \(3\/4\) {3}- {13}- {11}0 {9}-$/m,
  )
  assert.doesNotMatch(diagnostic, /selected by the pre-registered rule/)

  const calibration = formatReport(
    sampleMetrics({
      model: 'jev-1.14.0',
      golden: { ...sampleMetrics().golden, calibration: true },
      selected: { archive: 0.7, supersede: null, conflict: 0.5 },
    }),
  )
  assert.match(calibration, /threshold sweep on the dev split \(selection input;/)
  assert.match(
    calibration,
    /^selected by the pre-registered rule: archive 0\.7, supersede none, conflict 0\.5$/m,
  )
})

test('formatReport formats frozen mode with and without barEvidence', () => {
  const frozen = {
    frozen: { archive: 0.7, supersede: null, conflict: 0.5 },
    model: 'jev-1.14.0',
    source: { sha256: 'fedcba9876543210fedcba9876543210' },
  }
  const withoutBar = formatReport(sampleMetrics({ model: 'jev-1.14.0', thresholds: frozen }))
  assert.match(withoutBar, /^pass \(built-in thresholds\):/m)
  assert.match(
    withoutBar,
    /^frozen thresholds \(calibration fedcba987654, model jev-1\.14\.0\): archive 0\.7, supersede none, conflict 0\.5$/m,
  )
  assert.doesNotMatch(withoutBar, /bar diagnostics/)

  const metBar = formatReport(
    sampleMetrics({
      model: 'jev-1.14.0',
      thresholds: frozen,
      barEvidence: {
        provenance: 'personal-asserted',
        archive: { proposed: 40, correct: 39, precision: 0.975 },
        recurringEpisodicCollapses: 0,
        bar: { archivePrecision: 0.95, minArchiveProposals: 40, recurringEpisodicCollapses: 0 },
        met: { archive: true, recurringEpisodicCollapses: true, overall: true },
      },
    }),
  )
  assert.match(metBar, /^ {2}archive 0\.975 \(39\/40\), needs >= 0\.95 over >= 40: met$/m)
  assert.match(metBar, /^ {2}episodic collapses 0, needs 0: met$/m)
  assert.match(metBar, /^ {2}bar overall \(report-only, enables nothing\): met$/m)
})
