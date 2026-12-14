// SPDX-License-Identifier: Apache-2.0
// The quiet-project fixture (issue #606): the public invented file is frozen by its two
// checksums, matches the spec's composition table, carries each project's last write, and,
// within the rule's candidates, no single feature recovers a label. Reads the file only.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadGolden } from '../src/forgetting-eval.mjs'
import {
  prepareQuietGolden,
  QUIET_PROJECT_GOLDEN,
  QUIET_PROJECT_LABELS_SHA256,
  QUIET_PROJECT_SHA256,
  QUIET_SLICES,
} from '../src/forgetting-quiet-project.mjs'
import { fileSha256, labelsSha256 } from '../src/forgetting-thresholds.mjs'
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
function count(xs, key) {
  const counts = {}
  for (const x of xs) counts[key(x)] = (counts[key(x)] ?? 0) + 1
  return counts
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
