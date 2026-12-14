// SPDX-License-Identifier: Apache-2.0
// The quiet-project rule (issue #606), measured in the eval only: the public invented fixture is
// frozen and carries no trivial label tell, the rule's steps hold on the fake judge's answers,
// selection runs only on the pinned fixture and never reselects, and a frozen run refuses a
// selection that does not match and reports the bar over every item with projects anonymous.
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
  applyQuietProjectRule,
  criteriaSha256,
  prepareQuietGolden,
  QUIET_PROJECT_FAKE_ANSWERS,
  QUIET_PROJECT_GOLDEN,
  QUIET_PROJECT_LABELS_SHA256,
  QUIET_PROJECT_SHA256,
  QUIET_SLICES,
  quietBar,
  recordDecide,
  selectVeto,
} from '../src/forgetting-quiet-project.mjs'
import {
  CALIBRATION_FAKE_ANSWERS,
  CALIBRATION_GOLDEN,
  CALIBRATION_LABELS_SHA256,
  CALIBRATION_SHA256,
  fileSha256,
  labelsSha256,
} from '../src/forgetting-thresholds.mjs'
import { GIVEAWAY, stumpGain, TIME_CUE, UPDATE_CUE } from './forgetting-leakage.mjs'

const DAY = 86_400_000
const golden = prepareQuietGolden(loadGolden(QUIET_PROJECT_GOLDEN, QUIET_SLICES))
const { singles, neighbours } = golden.candidates
const candidates = golden.ruleCandidates
const now = golden.now.getTime()
const quietDays = (m) => (now - m.projectLastWriteAt.getTime()) / DAY
const labelOf = (m) => golden.labels[m.id]
/** The standing projects: quiet, but alive (eval/fixtures/README.md). */
const STANDING = ['bookkeeping', 'allotment', 'harbour-boat']
const tmp = () => mkdtempSync(join(tmpdir(), 'forgetting-quiet-'))
const quiet = (options) => runForgettingEval({ rule: 'quiet-project', ...options })
function count(xs, key) {
  const counts = {}
  for (const x of xs) counts[key(x)] = (counts[key(x)] ?? 0) + 1
  return counts
}
/** A byte-different copy of the fixture: same rows, not the pinned file. */
function copyOfFixture(dir, edit = (g) => g) {
  const path = join(dir, `copy-${Math.random().toString(36).slice(2)}.json`)
  writeFileSync(path, JSON.stringify(edit(JSON.parse(readFileSync(QUIET_PROJECT_GOLDEN, 'utf8')))))
  return path
}

test('the fixture is frozen and matches the composition table', () => {
  assert.equal(fileSha256(QUIET_PROJECT_GOLDEN), QUIET_PROJECT_SHA256)
  assert.equal(labelsSha256(golden.labels), QUIET_PROJECT_LABELS_SHA256)
  const labels = Object.values(golden.labels)
  assert.deepEqual(
    count(labels, (l) => l.slice),
    {
      'quiet-finished': 70,
      'quiet-still-valid': 50,
      'quiet-superseded': 20,
      'active-project': 30,
      'no-project': 15,
      'recurring-episodic': 20,
    },
  )
  assert.deepEqual(
    count(labels, (l) => l.split),
    { dev: 205 },
  )
  assert.deepEqual(Object.keys(golden.labels).sort(), singles.map((m) => m.id).sort())
  const inSlice = (slice) => singles.filter((m) => labelOf(m).slice === slice)
  assert.deepEqual(
    count(inSlice('quiet-finished'), (m) => m.memoryType),
    {
      decision: 28,
      preference: 18,
      fact: 24,
    },
  )
  assert.equal(inSlice('quiet-still-valid').filter((m) => STANDING.includes(m.project)).length, 25)
  const nearlyQuiet = inSlice('active-project').filter((m) => quietDays(m) >= 100)
  assert.equal(nearlyQuiet.length, 10)
  assert.ok(nearlyQuiet.every((m) => quietDays(m) < 120))
  assert.ok(inSlice('no-project').every((m) => m.project === null))
  for (const m of inSlice('recurring-episodic')) {
    assert.ok(['event', 'note'].includes(m.memoryType) && quietDays(m) >= 120)
  }
  // The rule's candidates are exactly the three quiet slices.
  assert.equal(candidates.length, 140)
  assert.ok(candidates.every((m) => labelOf(m).slice.startsWith('quiet-')))
  const projects = (rows) => new Set(rows.map((m) => m.project))
  assert.ok(projects(candidates).size >= 8)
  assert.ok(projects(singles.filter((m) => m.project && quietDays(m) < 120)).size >= 4)
  for (const n of Object.values(count(candidates, (m) => m.project))) assert.ok(n <= 140 / 4)
  for (const m of inSlice('quiet-superseded')) {
    assert.ok(neighbours.some((n) => n.forId === m.id && n.id === labelOf(m).relatedMemoryId))
  }
})

test('each project carries its last write, and the file is the candidate query shape', () => {
  const lastWrite = new Map()
  singles.forEach((m, i) => {
    assert.ok(m.lastTouchedAt.getTime() < now - 30 * DAY, 'every single is stale')
    assert.ok(i === 0 || singles[i - 1].lastTouchedAt <= m.lastTouchedAt, 'most stale first')
    assert.ok(m.content.length <= 1_200)
    if (m.project === null) {
      assert.equal(m.projectLastWriteAt, null)
      return
    }
    assert.ok(m.recordedAt <= m.projectLastWriteAt)
    const seen = lastWrite.get(m.project) ?? m.projectLastWriteAt.getTime()
    assert.equal(m.projectLastWriteAt.getTime(), seen, 'one last write per project')
    lastWrite.set(m.project, seen)
  })
  const byId = new Map(singles.map((m) => [m.id, m]))
  assert.ok(candidates.every((m) => neighbours.filter((n) => n.forId === m.id).length <= 3))
  for (const n of neighbours) {
    const single = byId.get(n.forId)
    assert.ok(single && n.memoryType === single.memoryType && n.recordedAt > single.recordedAt)
    assert.ok(n.content.length <= 300 && n.similarity < 0.82, 'at the floor it would be a pair')
  }
})

test('within the candidates no single feature recovers a label', () => {
  const nb = (m) => neighbours.filter((n) => n.forId === m.id)
  const rows = candidates.map((m, i) => ({ m, i }))
  const features = {
    length: (r) => r.m.content.length,
    position: (r) => r.i,
    age: (r) => (now - r.m.lastTouchedAt.getTime()) / DAY,
    neighbours: (r) => nb(r.m).length,
    topSimilarity: (r) => Math.max(0, ...nb(r.m).map((n) => n.similarity)),
    quietDays: (r) => quietDays(r.m),
    timeCue: (r) => (TIME_CUE.test(r.m.content) ? 1 : 0),
    updateCue: (r) => (nb(r.m).some((n) => UPDATE_CUE.test(n.content)) ? 1 : 0),
  }
  const is = (want) => (r) => labelOf(r.m).expected === want
  const tasks = [
    ...['archive', 'keep', 'supersede'].map((want) => [`${want} vs the rest`, rows, is(want)]),
    ['archive vs keep', rows.filter((r) => !is('supersede')(r)), is('archive')],
  ]
  for (const [task, rs, isPositive] of tasks) {
    for (const [name, feature] of Object.entries(features)) {
      const gain = stumpGain(rs.map(feature), rs.map(isPositive))
      assert.ok(gain <= 0.15, `${task}: ${name} recovers labels (gain ${gain.toFixed(3)})`)
    }
  }
  for (const m of [...singles, ...neighbours]) {
    assert.ok(!GIVEAWAY.test(`${m.topic} ${m.content}`), `give-away word in ${m.id}`)
  }
})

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
  // Pinned so a wording change in core shows here: a selection made under other wording is void.
  assert.equal(
    criteriaSha256(asked.requests),
    '5b1013a6c4341af0d7657592403e7754ec17247b46e8f5ecbba6ca77e7c91a71',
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
    [{ criteriaSha256: 'a'.repeat(64) }, /different criteria text/],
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
  const ask = (ref, criterion) => ({
    questions: {
      [ref]: {
        type: 'choice',
        instructions: `Judge item ${ref} in the data block.`,
        criteria: {
          keep: 'Still true.',
          [`supersede_by:${ref}n0`]: `Newer memory ${ref}n0 ${criterion}`,
        },
      },
    },
  })
  const digest = criteriaSha256([ask('s0', 'replaces it.')])
  assert.equal(criteriaSha256([ask('s7', 'replaces it.'), ask('s9', 'replaces it.')]), digest)
  assert.notEqual(criteriaSha256([ask('s0', 'states it more currently.')]), digest)
  assert.equal(criteriaSha256([]), null)
})
