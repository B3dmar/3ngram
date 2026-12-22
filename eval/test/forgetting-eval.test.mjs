// SPDX-License-Identifier: Apache-2.0
// Wiring test for the report-only forgetting eval harness. It runs the REAL
// runForgettingPass from the built @3ngram/core over the synthetic mirror with
// recorded fake answers: no network, no database, nothing written outside a
// temp dir. It pins the metrics shape, the zero-collapse count on the
// recurring-episodic slice, that dismissed verdicts are counted, and that the
// out file carries ids, counts and scores only (hard rule 6).
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { criteriaSha256, runForgettingPass } from '@3ngram/core'
import { createFakeGateway } from '@3ngram/llm'
import {
  assertAnswersMatchQuestions,
  createFixtureRepo,
  DEFAULT_ANSWERS,
  DEFAULT_GOLDEN,
  EVAL_USER,
  FORGET_DECIDE_OPERATION,
  formatReport,
  loadGolden,
  runForgettingEval,
} from '../src/forgetting-eval.mjs'
import { recordDecide } from '../src/forgetting-judge-record.mjs'
import {
  CALIBRATION_FAKE_ANSWERS,
  CALIBRATION_GOLDEN,
  CALIBRATION_SHA256,
  fileSha256,
} from '../src/forgetting-thresholds.mjs'

const FORBIDDEN_KEYS = new Set(['content', 'topic'])

/** Every topic and content string the synthetic mirror holds. */
function fixtureText() {
  const { candidates } = JSON.parse(readFileSync(DEFAULT_GOLDEN, 'utf8'))
  const memories = [
    ...candidates.singles,
    ...candidates.neighbours,
    ...candidates.pairs.flatMap((p) => [p.older, p.newer]),
  ]
  return memories.flatMap((m) => [m.topic, m.content])
}

function collectKeys(value, into = new Set()) {
  if (Array.isArray(value)) for (const v of value) collectKeys(v, into)
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      into.add(k)
      collectKeys(v, into)
    }
  }
  return into
}

test('runs the pass over the synthetic mirror and reports every metric', async () => {
  const outPath = join(mkdtempSync(join(tmpdir(), 'forgetting-eval-')), 'forgetting.json')
  const metrics = await runForgettingEval({ outPath })

  assert.equal(metrics.reportOnly, true)
  assert.equal(metrics.mode, 'fake')
  assert.equal(metrics.pass.skipped, 0)
  assert.equal(metrics.verdicts.total, metrics.pass.items)
  assert.deepEqual(Object.keys(metrics.splits), ['all', 'dev', 'heldout'])
  for (const split of Object.values(metrics.splits)) {
    assert.deepEqual(Object.keys(split.precision), [
      'archive',
      'supersede',
      'combined',
      'conflict',
      'byType',
    ])
    assert.equal(typeof split.keepRate.rate, 'number')
    assert.equal(split.ece.bins.length, 10)
    // The ADR bar: zero collapses on the recurring-episodic slice.
    assert.equal(split.falseCollapses.count, 0)
    assert.deepEqual(split.falseCollapses.memoryIds, [])
  }
  assert.equal(metrics.splits.all.falseCollapses.recurringEpisodic, 4)
  assert.equal(metrics.thresholds.split, 'dev')
  assert.equal(metrics.thresholds.archive.length, 10)
  assert.equal(metrics.thresholds.archive[0].threshold, 0.5)
  assert.equal(metrics.thresholds.conflict.at(-1).threshold, 0.95)

  // Dismissed verdicts (below threshold, not keep) are captured and counted, and
  // the pass's own dismissed count includes them plus the keeps.
  assert.ok(metrics.verdicts.dismissed > 0)
  assert.equal(metrics.pass.dismissed, metrics.verdicts.dismissed + metrics.verdicts.keep)
  assert.equal(metrics.pass.proposed, metrics.verdicts.proposed)

  // The mirror has one wrong archive on the still-valid slice: precision < 1 proves scoring.
  assert.equal(metrics.splits.all.precision.archive.precision, 0.75)
  assert.equal(metrics.splits.all.precision.supersede.precision, 1)
  assert.equal(metrics.splits.all.keepRate.rate, 0.75)
  assert.equal(metrics.splits.all.keepRate.judged, 4)
  // One episodic label (a neighbour only) was never a candidate: judged < labelled.
  assert.equal(metrics.splits.all.falseCollapses.judged, 3)
  assert.equal(metrics.splits.all.ece.value, 0.1227)

  const written = JSON.parse(readFileSync(outPath, 'utf8'))
  assert.deepEqual(written, metrics)
  const keys = collectKeys(written)
  for (const key of FORBIDDEN_KEYS) assert.ok(!keys.has(key), `out file must not carry "${key}"`)
  const outText = readFileSync(outPath, 'utf8')
  const report = formatReport(metrics)
  for (const text of fixtureText()) {
    assert.ok(!outText.includes(text), 'out file must not carry memory text')
    assert.ok(!report.includes(text), 'report must not carry memory text')
  }
})

test('an answers file that drifted from the asked refs is an error, not a silent keep', () => {
  const calls = [{ request: { questions: { p0: {}, s0: {} } } }]
  assertAnswersMatchQuestions(['p0', 's0'], calls)
  assert.throws(() => assertAnswersMatchQuestions(['p0'], calls), /missing \[s0\]/)
  assert.throws(() => assertAnswersMatchQuestions(['p0', 's0', 's1'], calls), /extra \[s1\]/)
})

test('loadGolden rejects a bad schema and a missing file', () => {
  assert.throws(() => loadGolden('/nonexistent/golden.json'), /not found/)
  assert.throws(
    () => loadGolden(fileURLToPath(new URL('../package.json', import.meta.url))),
    /version must be 1/,
  )
})

test('runForgettingEval fails closed on v2 thresholds and 1-word criteria digest mismatches', async () => {
  const dir = tmpdir()
  const work = mkdtempSync(join(dir, 'forgetting-eval-provenance-'))
  const selectPath = join(work, 'thresholds.json')
  await runForgettingEval({
    goldenPath: CALIBRATION_GOLDEN,
    answersPath: CALIBRATION_FAKE_ANSWERS,
    outPath: join(work, 'calibration.json'),
    selectPath,
  })
  const selection = JSON.parse(readFileSync(selectPath, 'utf8'))
  const v2Path = join(work, 'v2.json')
  const { criteriaSha256: _drop, ...v2Source } = selection.source
  writeFileSync(v2Path, JSON.stringify({ ...selection, version: 2, source: v2Source }))
  await assert.rejects(
    runForgettingEval({ outPath: join(work, 'out-v2.json'), thresholdsPath: v2Path }),
    /version must be 3/,
  )

  const golden = loadGolden(DEFAULT_GOLDEN)
  const answers = JSON.parse(readFileSync(DEFAULT_ANSWERS, 'utf8'))
  const asked = recordDecide(
    createFakeGateway({ decisions: { [FORGET_DECIDE_OPERATION]: answers } }),
  )
  const { repo } = createFixtureRepo(golden.candidates)
  await runForgettingPass(EVAL_USER, { gateway: asked.gateway, repo, now: golden.now })
  const baseCriterion = asked.requests[0].questions.p0.criteria.supersede_older
  const mutatedDigest = criteriaSha256({
    shapeOverrides: {
      pair: { criteria: { supersede_older: baseCriterion.replace('replaces', 'updates') } },
    },
  })
  const mismatchedPath = join(work, 'mismatched.json')
  writeFileSync(
    mismatchedPath,
    JSON.stringify({
      ...selection,
      source: { ...selection.source, criteriaSha256: mutatedDigest },
    }),
  )
  await assert.rejects(
    runForgettingEval({ outPath: join(work, 'out-mismatch.json'), thresholdsPath: mismatchedPath }),
    /criteriaSha256/,
  )
  assert.equal(fileSha256(CALIBRATION_GOLDEN), CALIBRATION_SHA256)
})
