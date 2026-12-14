// SPDX-License-Identifier: Apache-2.0
// The quiet-project rule (issue #606), measured in the eval only: the judge is asked only about
// candidates, the rule's steps hold on the fake judge's answers, selection runs only on the
// pinned fixture and never reselects, and a frozen run refuses a selection that does not match
// and reports the bar over every item with projects anonymous. The fixture's own checks are in
// forgetting-quiet-project-fixture.test.mjs.
// Fake answers only: no network, no database, nothing written outside a temp dir.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createFakeGateway } from '@3ngram/llm'
import {
  cliOptions,
  createFixtureRepo,
  EVAL_USER,
  FORGET_DECIDE_OPERATION,
  formatReport,
  loadGolden,
  runForgettingEval,
} from '../src/forgetting-eval.mjs'
import {
  askedWithin,
  criteriaParts,
  criteriaSha256,
  partsSha256,
  recordDecide,
  runModel,
} from '../src/forgetting-judge-record.mjs'
import {
  applyQuietProjectRule,
  prepareQuietGolden,
  QUIET_PROJECT_FAKE_ANSWERS,
  QUIET_PROJECT_GOLDEN,
  QUIET_PROJECT_LABELS_SHA256,
  QUIET_PROJECT_SHA256,
  QUIET_SLICES,
  quietBar,
  selectVeto,
  vetoQualifies,
} from '../src/forgetting-quiet-project.mjs'
import {
  CALIBRATION_FAKE_ANSWERS,
  CALIBRATION_GOLDEN,
  CALIBRATION_LABELS_SHA256,
  CALIBRATION_SHA256,
  fileSha256,
  labelsSha256,
} from '../src/forgetting-thresholds.mjs'

const DAY = 86_400_000
const golden = prepareQuietGolden(loadGolden(QUIET_PROJECT_GOLDEN, QUIET_SLICES))
const { singles, neighbours } = golden.candidates
const candidates = golden.ruleCandidates
const now = golden.now.getTime()
const labelOf = (m) => golden.labels[m.id]
const tmp = () => mkdtempSync(join(tmpdir(), 'forgetting-quiet-'))
const quiet = (options) => runForgettingEval({ rule: 'quiet-project', ...options })
/** A byte-different copy of the fixture: same rows, not the pinned file. */
function copyOfFixture(dir) {
  const path = join(dir, `copy-${Math.random().toString(36).slice(2)}.json`)
  writeFileSync(path, JSON.stringify(JSON.parse(readFileSync(QUIET_PROJECT_GOLDEN, 'utf8'))))
  return path
}

test('the judge is asked only about candidates, in the state the pass sends today', async () => {
  const answers = JSON.parse(readFileSync(QUIET_PROJECT_FAKE_ANSWERS, 'utf8'))
  const fake = createFakeGateway({ decisions: { [FORGET_DECIDE_OPERATION]: answers } })
  const asked = recordDecide(fake)
  const { runForgettingPass } = await import('@3ngram/core')
  const { repo } = createFixtureRepo({ singles: candidates, neighbours, pairs: [] })
  const pass = await runForgettingPass(EVAL_USER, { gateway: asked.gateway, repo, now: golden.now })
  assert.equal(pass.items, 140)
  assert.equal(asked.requests.length, fake.calls.decide.length)
  for (const { state } of asked.requests) {
    // Today's state, unchanged: it already names the memory's own project. What #604 measured
    // and the spec keeps out is a project signal (projectLastWriteAt or quiet days) added to it.
    assert.doesNotMatch(state, /projectLastWriteAt/, 'no project last write is sent')
    const items = JSON.parse(state.split('\n').find((line) => line.startsWith('{'))).items
    for (const item of items) {
      assert.deepEqual(Object.keys(item.memory), [
        'type',
        'scope',
        'project',
        'topic',
        'content',
        'recordedAt',
        'lastTouchedAt',
      ])
    }
  }
  // The fixture asks both question shapes, with neighbours and without, so a capture of either
  // scores against its selection.
  assert.equal(criteriaParts(asked.requests).length, 2)
  // Pinned so a wording change in core shows here: a selection made under other wording is void.
  assert.equal(
    criteriaSha256(asked.requests),
    'e7c3d69e8fd3bab23c94ff69294353e1dbbde5392054489d098c28991e3c7bac',
  )
})

test('rule steps 1 to 6 on fake verdicts', () => {
  const at = (days) => new Date(now - days * DAY)
  const row = (id, extra = {}) => ({
    id,
    memoryType: 'decision',
    project: 'p',
    lastTouchedAt: at(200),
    projectLastWriteAt: at(150),
    ...extra,
  })
  const rows = [
    row('keep-high'),
    row('keep-low'),
    row('keep-at'),
    row('supersede'),
    row('archive'),
    row('unjudged'),
    row('no-project', { project: null, projectLastWriteAt: null }),
    row('no-project-dated', { project: null }),
    row('written-recently', { projectLastWriteAt: at(119.9) }),
    row('quiet-exactly', { projectLastWriteAt: at(120) }),
    row('event', { memoryType: 'event' }),
    row('note', { memoryType: 'note' }),
    row('blocker', { memoryType: 'blocker' }),
    row('fresh', { lastTouchedAt: at(29) }),
  ]
  const archiveAll = [
    'no-project',
    'no-project-dated',
    'written-recently',
    'quiet-exactly',
    'event',
    'note',
  ]
  const verdicts = [
    { memoryId: 'keep-high', action: 'keep', probability: 0.9 },
    { memoryId: 'keep-low', action: 'keep', probability: 0.6 },
    { memoryId: 'keep-at', action: 'keep', probability: 0.7 },
    { memoryId: 'supersede', action: 'supersede', probability: 0.99 },
    { memoryId: 'archive', action: 'archive', probability: 0.51 },
    ...[...archiveAll, 'blocker', 'fresh'].map((id) => ({
      memoryId: id,
      action: 'archive',
      probability: 0.99,
    })),
  ]
  const apply = (veto) => applyQuietProjectRule({ singles: rows, now: golden.now, verdicts, veto })
  const r = apply(0.7)
  assert.deepEqual(r.candidates, [
    'keep-high',
    'keep-low',
    'keep-at',
    'supersede',
    'archive',
    'unjudged',
    'quiet-exactly',
  ])
  // A keep at or above the veto removes the candidate; below it, the candidate is proposed.
  assert.deepEqual(r.vetoed, ['keep-high', 'keep-at'])
  assert.deepEqual(r.proposed, ['keep-low', 'archive', 'quiet-exactly'])
  assert.deepEqual([r.superseded, r.unjudged], [['supersede'], ['unjudged']])
  // A supersede verdict is never an archive proposal at any veto, nor is a non-candidate.
  for (const veto of [0.5, 0.95]) {
    const proposed = apply(veto).proposed
    for (const id of [
      'supersede',
      'no-project',
      'no-project-dated',
      'written-recently',
      'event',
      'note',
      'blocker',
      'fresh',
    ]) {
      assert.ok(!proposed.includes(id), `${id} proposed at ${veto}`)
    }
  }
  assert.deepEqual(apply(0.95).proposed, [
    'keep-high',
    'keep-low',
    'keep-at',
    'archive',
    'quiet-exactly',
  ])
  assert.deepEqual(apply(null).proposed, [], 'with no qualifying veto the rule proposes nothing')
})

test('a file that repeats a memory is refused before anything is judged', async () => {
  // One proposal per memory (rule step 6): a repeated row would be judged and counted twice.
  const dir = tmp()
  const raw = JSON.parse(readFileSync(QUIET_PROJECT_GOLDEN, 'utf8'))
  raw.candidates.singles.splice(1, 0, raw.candidates.singles[0])
  const path = join(dir, 'repeated.json')
  writeFileSync(path, JSON.stringify(raw))
  assert.throws(() => prepareQuietGolden(loadGolden(path, QUIET_SLICES)), /singles\[1\] repeats/)
  await assert.rejects(quiet({ goldenPath: path, outPath: join(dir, 'x.json') }), /repeats memory/)
})

test('selection runs on the pinned fixture once and records its provenance', async () => {
  const dir = tmp()
  const selectPath = join(dir, 'quiet.json')
  const m = await quiet({ outPath: join(dir, 'out.json'), selectPath })
  assert.deepEqual(m.selected, { veto: 0.7 })
  assert.deepEqual([m.pass.items, m.quietProject.candidates], [140, 140])
  assert.deepEqual(m.quietProject.verdicts, { keep: 79, archive: 44, supersede: 17 })
  // Pinned on the fake answers: 0.70 is the highest veto at 0.97 (58/59); 0.75 gives 63/65.
  const at = (v) => m.quietProject.sweep.find((row) => row.veto === v)
  assert.deepEqual([at(0.7).proposed, at(0.7).correct], [59, 58])
  assert.deepEqual([at(0.75).proposed, at(0.75).correct], [65, 63])
  assert.equal(at(0.5).superseded, 17)
  assert.match(formatReport(m), /selected by the pre-registered rule \(highest veto .*\): 0\.70$/m)
  // Each row says whether it meets the rule; the highest yes is the selected value.
  assert.match(formatReport(m), /^ {2}0\.70 {2}0\.9831 \(58\/59\) +yes +64 /m)
  assert.match(formatReport(m), /^ {2}0\.75 {2}0\.9692 \(63\/65\) +no +58 /m)
  assert.deepEqual(
    m.quietProject.sweep.map((row) => row.qualifies),
    m.quietProject.sweep.map((row) => row.veto <= 0.7),
  )
  // The live run on 2026-12-14 just missed at 32/33: printed to three places it read 0.970.
  const boundary = structuredClone(m)
  boundary.quietProject.sweep[2] = { ...at(0.6), proposed: 33, correct: 32, precision: 0.9697 }
  boundary.quietProject.sweep[2].qualifies = vetoQualifies(boundary.quietProject.sweep[2])
  assert.match(formatReport(boundary), /^ {2}0\.60 {2}0\.9697 \(32\/33\) +no +/m)
  assert.doesNotMatch(formatReport(boundary), / 0\.970 /)
  const file = JSON.parse(readFileSync(selectPath, 'utf8'))
  assert.deepEqual(
    [file.rule, file.quietDays, file.veto, file.model, file.mode],
    ['quiet-project', 120, 0.7, 'fake-judgment', 'fake'],
  )
  assert.deepEqual(file.source, {
    fixture: 'forgetting-quiet-project.json',
    sha256: QUIET_PROJECT_SHA256,
    labelsSha256: QUIET_PROJECT_LABELS_SHA256,
  })
  assert.equal(file.criteriaSha256, m.quietProject.criteriaSha256)
  assert.equal(file.criteriaSha256, partsSha256(file.criteriaParts))
  assert.equal(file.sweep.length, 10)
  // The first complete run selects; a second never reselects.
  const before = readFileSync(selectPath, 'utf8')
  await assert.rejects(quiet({ outPath: join(dir, 'again.json'), selectPath }), /exists/)
  assert.equal(readFileSync(selectPath, 'utf8'), before)
  await assert.rejects(
    quiet({
      goldenPath: copyOfFixture(dir),
      outPath: join(dir, 'x.json'),
      selectPath: join(dir, 'y.json'),
    }),
    /selected only on eval\/fixtures\/forgetting-quiet-project\.json/,
  )
  await assert.rejects(
    quiet({ goldenPath: copyOfFixture(dir), outPath: join(dir, 'x.json') }),
    /only with --thresholds/,
  )
  // A run that leaves a candidate unjudged cannot select.
  const answers = JSON.parse(readFileSync(QUIET_PROJECT_FAKE_ANSWERS, 'utf8'))
  answers.s0 = { ...answers.s0, choice: 'not-a-choice' }
  const broken = join(dir, 'broken-answers.json')
  writeFileSync(broken, JSON.stringify(answers))
  await assert.rejects(
    quiet({ answersPath: broken, outPath: join(dir, 'x.json'), selectPath: join(dir, 'z.json') }),
    /did not judge every candidate/,
  )
})

test('when no veto qualifies the selection records none and the rule proposes nothing', async () => {
  const row = (veto, proposed, correct) => ({ veto, proposed, correct })
  assert.equal(
    selectVeto([row(0.5, 30, 29), row(0.6, 40, 39), row(0.7, 9, 9), row(0.8, 50, 45)]),
    0.6,
  )
  assert.equal(selectVeto([row(0.5, 9, 9), row(0.6, 50, 48)]), null, '0.96 misses the 0.97 margin')
  // The unrounded ratio decides: 32/33 = 0.9697 misses 0.97 although it rounds to 0.970.
  assert.equal(vetoQualifies({ proposed: 33, correct: 32 }), false)
  assert.equal(vetoQualifies({ proposed: 10, correct: 10 }), true)
  assert.equal(vetoQualifies({ proposed: 9, correct: 9 }), false, 'under 10 proposals')
  assert.equal(vetoQualifies({ proposed: 100, correct: 97 }), true, 'exactly at 0.97')
  assert.equal(selectVeto([row(0.5, 23, 22), row(0.6, 33, 32), row(0.65, 37, 35)]), null)
  const dir = tmp()
  const answers = JSON.parse(readFileSync(QUIET_PROJECT_FAKE_ANSWERS, 'utf8'))
  candidates.forEach((m, i) => {
    if (labelOf(m).expected !== 'keep') return
    answers[`s${i}`] = {
      type: 'choice',
      choice: 'archive',
      confidence: 0.9,
      probabilities: { keep: 0.1, archive: 0.9 },
    }
  })
  const answersPath = join(dir, 'archive-everything.json')
  writeFileSync(answersPath, JSON.stringify(answers))
  const selectPath = join(dir, 'none.json')
  const m = await quiet({ answersPath, outPath: join(dir, 'out.json'), selectPath })
  assert.deepEqual(m.selected, { veto: null })
  assert.match(formatReport(m), /: none \(the rule proposes nothing\)$/m)
  const frozen = await quiet({
    goldenPath: copyOfFixture(dir),
    answersPath,
    thresholdsPath: selectPath,
    outPath: join(dir, 'frozen.json'),
  })
  assert.deepEqual(frozen.quietProject.scoring.archive, {
    proposed: 0,
    correct: 0,
    precision: null,
  })
  assert.equal(frozen.barEvidence.met.archive, false)
})

test('a frozen run refuses a selection that does not match', async () => {
  const dir = tmp()
  const selectPath = join(dir, 'quiet.json')
  await quiet({ outPath: join(dir, 'out.json'), selectPath })
  const good = JSON.parse(readFileSync(selectPath, 'utf8'))
  const reworded = [...good.criteriaParts.slice(1), 'f'.repeat(64)].sort()
  const capture = copyOfFixture(dir)
  let files = 0
  const frozenWith = (body) => {
    files += 1
    const path = join(dir, `selection-${files}.json`)
    writeFileSync(path, JSON.stringify(body))
    return quiet({ goldenPath: capture, thresholdsPath: path, outPath: join(dir, 'x.json') })
  }
  const forged = [
    [{ source: { ...good.source, sha256: 'f'.repeat(64) } }, /not selected on the pinned fixture/],
    [{ source: { ...good.source, labelsSha256: 'f'.repeat(64) } }, /pinned label checksum/],
    [{ rule: 'other-rule' }, /rule is not quiet-project/],
    [{ quietDays: 90 }, /N is 90, not the pre-registered 120 days/],
    [{ staleDays: 14 }, /rule staleDays/],
    [{ candidateTypes: ['decision'] }, /rule candidateTypes/],
    [{ selection: { ...good.selection, pick: 'lowest' } }, /selection rule differs/],
    [{ version: 2 }, /version must be 1/],
    [{ veto: 0.83 }, /veto must be null or swept/],
    [{ model: 'jev-x' }, /selected with model jev-x/],
    [{ criteriaSha256: 'a'.repeat(64) }, /criteriaSha256 does not match its parts/],
    [{ criteriaParts: 'a'.repeat(64) }, /criteriaParts must be a list of digests/],
    // A consistent file selected under other wording: the run asks a part it never saw.
    [{ criteriaParts: reworded, criteriaSha256: partsSha256(reworded) }, /different criteria text/],
  ]
  for (const [edit, refusal] of forged)
    await assert.rejects(frozenWith({ ...good, ...edit }), refusal)
  // The calibration step's selection file is refused, and its checksums are untouched.
  const calibrationSelection = join(dir, 'calibration-thresholds.json')
  await runForgettingEval({
    goldenPath: CALIBRATION_GOLDEN,
    answersPath: CALIBRATION_FAKE_ANSWERS,
    outPath: join(dir, 'calibration.json'),
    selectPath: calibrationSelection,
  })
  await assert.rejects(
    quiet({
      goldenPath: capture,
      thresholdsPath: calibrationSelection,
      outPath: join(dir, 'x.json'),
    }),
    /calibration thresholds file, not a quiet-project selection/,
  )
  assert.equal(fileSha256(CALIBRATION_GOLDEN), CALIBRATION_SHA256)
  assert.equal(labelsSha256(loadGolden(CALIBRATION_GOLDEN).labels), CALIBRATION_LABELS_SHA256)
})

test('a frozen run reports the bar over every item, with projects anonymous', async () => {
  const dir = tmp()
  const selectPath = join(dir, 'quiet.json')
  await quiet({ outPath: join(dir, 'select.json'), selectPath })
  const capture = copyOfFixture(dir)
  const outPath = join(dir, 'frozen.json')
  const m = await quiet({ goldenPath: capture, thresholdsPath: selectPath, outPath })
  const s = m.quietProject.scoring
  assert.equal(m.quietProject.sweep, undefined, 'frozen scoring carries no sweep')
  assert.deepEqual(s.archive, { proposed: 59, correct: 58, precision: 0.9831 })
  assert.deepEqual(
    [s.vetoed, s.superseded, s.unjudged, s.recurringEpisodicCollapses],
    [64, 17, 0, 0],
  )
  assert.equal(s.perProject.projects, 11)
  assert.deepEqual(
    Object.keys(s.perProject.counts),
    Array.from({ length: 11 }, (_, i) => `project-${i + 1}`),
  )
  assert.equal(
    Object.values(s.perProject.counts).reduce((a, b) => a + b, 0),
    59,
  )
  assert.equal(s.perProject.largestShare, +(8 / 59).toFixed(4))
  assert.deepEqual(m.barEvidence.met, {
    archive: true,
    recurringEpisodicCollapses: true,
    overall: null,
  })
  assert.equal(m.barEvidence.provenance, 'unasserted')
  const report = formatReport(m)
  assert.match(report, /^ {2}archive 0\.983 \(58\/59\), needs >= 0\.95 over >= 40: met$/m)
  assert.match(report, /^ {2}episodic collapses 0, needs 0: met$/m)
  assert.match(report, /^ {2}bar overall: not evaluated \(personal evidence not asserted\)$/m)
  assert.match(report, /proposals per project \(anonymous\): project-1 8, /)
  // Counts only: no project name, topic or content in the report or the out file.
  const outText = readFileSync(outPath, 'utf8')
  const projectNames = [...new Set(singles.map((m) => m.project).filter(Boolean))]
  for (const text of [
    ...projectNames.map((p) => `"${p}"`),
    ...singles.flatMap((x) => [x.topic, x.content]),
  ]) {
    assert.ok(!outText.includes(text) && !report.includes(text), 'no memory text or project name')
  }
  // The overall verdict needs the caller's assertion (fake data here: this exercises the flag only).
  const asserted = await quiet({
    goldenPath: capture,
    thresholdsPath: selectPath,
    personalEvidence: true,
    outPath: join(dir, 'asserted.json'),
  })
  assert.deepEqual(
    [asserted.barEvidence.provenance, asserted.barEvidence.met.overall],
    ['personal-asserted', true],
  )
  // On the pinned fixture: no bar, and no personal evidence.
  const onFixture = await quiet({ thresholdsPath: selectPath, outPath: join(dir, 'fixture.json') })
  assert.equal(onFixture.barEvidence, undefined)
  await assert.rejects(
    quiet({ thresholdsPath: selectPath, personalEvidence: true, outPath: join(dir, 'x.json') }),
    /--personal-evidence requires --thresholds on a file other than the fixture/,
  )
  // Precision is judged on the unrounded ratio: 1899/1999 rounds to 0.95 but misses the bar.
  const bar = (proposed, correct) =>
    quietBar(
      {
        archive: { proposed, correct, precision: +(correct / proposed).toFixed(4) },
        recurringEpisodicCollapses: 0,
      },
      true,
    ).met
  assert.deepEqual(
    [bar(40, 38).archive, bar(1999, 1899).archive, bar(39, 39).archive],
    [true, false, false],
  )
})

test('the rule flag, and digests that follow the wording, not the refs', () => {
  assert.equal(cliOptions(['--rule', 'quiet-project']).rule, 'quiet-project')
  assert.equal(cliOptions(['--rule=quiet-project']).rule, 'quiet-project')
  assert.equal(cliOptions([]).rule, undefined)
  for (const args of [['--rule'], ['--rule='], ['--rule', 'other'], ['--rule', '--live']]) {
    assert.throws(() => cliOptions(args), /--rule must be one of: quiet-project/, args.join(' '))
  }
  assert.deepEqual([cliOptions([]).goldenPath, cliOptions([]).answersPath], [undefined, undefined])
  // A question as the pass builds it: keep and archive always, one supersede per neighbour.
  const ask = (ref, criterion, neighbours = 1, drop = []) => {
    const criteria = { keep: 'Still true.', archive: 'No longer useful.' }
    for (let n = 0; n < neighbours; n += 1) {
      criteria[`supersede_by:${ref}n${n}`] = `Newer memory ${ref}n${n} ${criterion}`
    }
    for (const key of drop) delete criteria[key]
    const question = {
      type: 'choice',
      instructions: `Judge item ${ref} in the data block.`,
      criteria,
    }
    return { questions: { [ref]: question } }
  }
  const digest = criteriaSha256([ask('s0', 'replaces it.')])
  assert.equal(criteriaSha256([ask('s7', 'replaces it.', 3), ask('s9', 'replaces it.')]), digest)
  assert.notEqual(criteriaSha256([ask('s0', 'states it more currently.')]), digest)
  assert.equal(criteriaSha256([]), null)
  // The selection asks both shapes. A capture that needs only one (no neighbours) is accepted;
  // reworded text, or a question that lost a choice, is a shape the selection never asked.
  const selected = criteriaParts([ask('s0', 'replaces it.', 2), ask('s1', 'replaces it.', 0)])
  assert.equal(selected.length, 2)
  assert.ok(askedWithin(criteriaParts([ask('s4', 'replaces it.', 0)]), selected))
  assert.ok(askedWithin(criteriaParts([ask('s4', 'replaces it.', 3)]), selected))
  assert.ok(!askedWithin(criteriaParts([ask('s0', 'states it more currently.')]), selected))
  for (const drop of [['archive'], ['keep'], ['keep', 'archive']]) {
    for (const neighbours of [0, 1]) {
      const parts = criteriaParts([ask('s0', 'replaces it.', neighbours, drop)])
      assert.ok(!askedWithin(parts, selected), `dropped ${drop} accepted`)
    }
  }
  assert.ok(!askedWithin([], selected), 'a run that asked nothing matches nothing')
  // One model per run: a batch answered by another model makes the run unscorable.
  assert.equal(runModel([{ model: 'jev-a' }, { model: 'jev-a' }]), 'jev-a')
  assert.equal(runModel([]), null)
  assert.throws(
    () => runModel([{ model: 'jev-a' }, { model: 'jev-b' }]),
    /more than one model \(jev-a, jev-b\)/,
  )
})
