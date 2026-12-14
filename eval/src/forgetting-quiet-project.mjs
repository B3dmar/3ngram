// SPDX-License-Identifier: Apache-2.0
// The quiet-project forgetting rule (issue #606), MEASURED IN THE EVAL ONLY. It is not in the
// shipped pass: the pass's candidate query, thresholds, judge state and criteria are unchanged.
//
// THE RULE, fixed beforehand (eval/fixtures/README.md gives it in full):
//   1. Candidate: a stale (30 days) decision, preference or fact in a project with no write for
//      N = 120 days at the run's clock. No project, blocker, event or note: never a candidate.
//   2. A project's last write is the newest recorded_at filed under it, never updated_at. A
//      golden file carries it on every single as `projectLastWriteAt`.
//   3. N was fixed beforehand; the fixture does not select it.
//   4. The judge is asked what the pass asks today; a keep at or above the veto removes it.
//   5. A supersede verdict is never an archive proposal: it belongs to the supersede path.
//   6. Every other candidate is an archive proposal, one per memory, for review.
//
// THE PROTOCOL. The veto is selected only on the pinned public fixture, by the pre-registered
// rule below, and frozen in a selection file; any other file is scored only with a frozen veto.
// Report-only: nothing here gates a merge or enables anything.
//
// Hard rule 6: counts, hashes and scores only, with projects under anonymous keys. No topic,
// content, project name or per-item verdict is printed or written.
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import {
  assertAnswersMatchQuestions,
  createFixtureRepo,
  createGateway,
  DEFAULT_OUT,
  EVAL_USER,
  loadGolden,
  memoryTypes,
} from './forgetting-eval.mjs'
import {
  barEvidence,
  CALIBRATION_SHA256,
  fileSha256,
  labelsSha256,
  THRESHOLD_GRID,
} from './forgetting-thresholds.mjs'

const here = dirname(fileURLToPath(import.meta.url))
export const QUIET_PROJECT_GOLDEN = join(here, '../fixtures/forgetting-quiet-project.json')
/** A wiring fake for CI, never judge output: a veto selected with it records model fake-judgment. */
export const QUIET_PROJECT_FAKE_ANSWERS = join(
  here,
  '../fixtures/forgetting-quiet-project-fake-answers.json',
)

/** Frozen before any judge run; a changed byte is a new fixture and a new pre-registration. */
export const QUIET_PROJECT_SHA256 =
  '458c31484bfaa9284ce2eb2004197b158e952db0f3a96c36dee3f175afd27c8c'
export const QUIET_PROJECT_LABELS_SHA256 =
  'c6604a6dc00738543008f77f048b0db714781e19f9aa23ddd79f4e35e35f1125'

/** Rule steps 1 to 3. */
export const QUIET_PROJECT_RULE = Object.freeze({
  rule: 'quiet-project',
  quietDays: 120,
  staleDays: 30,
  candidateTypes: Object.freeze(['decision', 'preference', 'fact']),
})

/**
 * Pre-registered veto selection: the HIGHEST grid value whose archive precision on the pinned
 * fixture reaches 0.97 over at least 10 proposals, judged on the unrounded ratio. A higher veto
 * removes fewer candidates, so the highest qualifying value gives the most proposals. None
 * qualifying selects null, and the rule proposes nothing.
 */
export const VETO_SELECTION = Object.freeze({
  grid: THRESHOLD_GRID,
  minPrecision: 0.97,
  minProposals: 10,
  pick: 'highest',
})

/** Each quiet-project slice and the label it carries. `keep` on a non-candidate means never proposed. */
export const QUIET_SLICE_EXPECTED = Object.freeze({
  'quiet-finished': 'archive',
  'quiet-still-valid': 'keep',
  'quiet-superseded': 'supersede',
  'active-project': 'keep',
  'no-project': 'keep',
  'recurring-episodic': 'keep',
})
export const QUIET_SLICES = Object.freeze(Object.keys(QUIET_SLICE_EXPECTED))

const DAY_MS = 86_400_000
const EPISODIC_TYPES = ['event', 'note']
const round = (n) => +n.toFixed(4)
const sha256 = (text) => createHash('sha256').update(text).digest('hex')
const plain = (value) => JSON.parse(JSON.stringify(value))

/** Steps 1 and 2: is this single a candidate at `now`? Fails closed on a missing last write. */
export function isQuietProjectCandidate(memory, now, rule = QUIET_PROJECT_RULE) {
  if (!rule.candidateTypes.includes(memory.memoryType)) return false
  if (memory.project == null || !(memory.projectLastWriteAt instanceof Date)) return false
  const t = now.getTime()
  const stale = memory.lastTouchedAt.getTime() < t - rule.staleDays * DAY_MS
  return stale && memory.projectLastWriteAt.getTime() <= t - rule.quietDays * DAY_MS
}

function reviveLastWrite(m, where) {
  const value = m.projectLastWriteAt
  if (m.project == null) {
    if (value != null) throw new Error(`golden: ${where}.projectLastWriteAt needs a project`)
    return null
  }
  const date = new Date(value)
  if (typeof value !== 'string' || Number.isNaN(date.getTime())) {
    throw new Error(`golden: ${where}.projectLastWriteAt is not an ISO date string`)
  }
  if (m.recordedAt > date) throw new Error(`golden: ${where} postdates its project's last write`)
  return date
}

/**
 * Check a golden file loaded with QUIET_SLICES against the rule's needs, revive each single's
 * project last write, and list the rule's candidates (step 1) in file order.
 */
export function prepareQuietGolden(golden) {
  if (!golden.nowFromFile) throw new Error('golden: the quiet-project rule needs "now" in the file')
  if (golden.candidates.pairs.length > 0) {
    throw new Error('golden: the quiet-project rule judges singles only; pairs must be empty')
  }
  const lastWrite = new Map()
  const singles = golden.candidates.singles.map((m, i) => {
    const projectLastWriteAt = reviveLastWrite(m, `singles[${i}]`)
    if (projectLastWriteAt !== null) {
      const seen = lastWrite.get(m.project) ?? projectLastWriteAt.getTime()
      if (seen !== projectLastWriteAt.getTime()) {
        throw new Error(`golden: singles[${i}] disagrees on its project's last write`)
      }
      lastWrite.set(m.project, seen)
    }
    return { ...m, projectLastWriteAt }
  })
  for (const [id, label] of Object.entries(golden.labels)) {
    if (QUIET_SLICE_EXPECTED[label.slice] !== label.expected) {
      throw new Error(
        `golden: label ${id} in ${label.slice} must expect ${QUIET_SLICE_EXPECTED[label.slice]}`,
      )
    }
  }
  const ruleCandidates = singles.filter((m) => isQuietProjectCandidate(m, golden.now))
  for (const m of ruleCandidates) {
    if (!Object.hasOwn(golden.labels, m.id))
      throw new Error(`golden: candidate ${m.id} has no label`)
  }
  return { ...golden, candidates: { ...golden.candidates, singles }, ruleCandidates }
}

/** Steps 4 to 6 for one candidate's verdict under a numeric veto. */
export function ruleOutcome(verdict, veto) {
  if (verdict === undefined) return 'unjudged'
  if (verdict.action === 'supersede') return 'superseded'
  if (verdict.action === 'keep') return verdict.probability >= veto ? 'vetoed' : 'proposed'
  return verdict.action === 'archive' ? 'proposed' : 'unjudged'
}

/**
 * Rule steps 1 to 6 over a file's singles and the judge's per-item verdicts. A null veto (none
 * qualified) proposes nothing. Returns memory ids per outcome; the caller reports counts only.
 */
export function applyQuietProjectRule({ singles, now, verdicts, veto }) {
  const byId = new Map(verdicts.map((v) => [v.memoryId, v]))
  const out = { candidates: [], proposed: [], vetoed: [], superseded: [], unjudged: [] }
  for (const m of singles) {
    if (!isQuietProjectCandidate(m, now)) continue
    out.candidates.push(m.id)
    if (veto !== null) out[ruleOutcome(byId.get(m.id), veto)].push(m.id)
  }
  return out
}

function archiveCounts(proposed, labels) {
  const correct = proposed.filter((id) => labels[id]?.expected === 'archive').length
  const precision = proposed.length === 0 ? null : round(correct / proposed.length)
  return { proposed: proposed.length, correct, precision }
}

/** Archive precision and outcome counts at every grid value. */
export function vetoSweep(input) {
  return VETO_SELECTION.grid.map((veto) => {
    const r = applyQuietProjectRule({ ...input, veto })
    return {
      veto,
      ...archiveCounts(r.proposed, input.labels),
      vetoed: r.vetoed.length,
      superseded: r.superseded.length,
      unjudged: r.unjudged.length,
    }
  })
}

/** The pre-registered rule over a sweep: the highest qualifying veto, or null. */
export function selectVeto(sweep, rule = VETO_SELECTION) {
  const ok = sweep.filter(
    (row) => row.proposed >= rule.minProposals && row.correct / row.proposed >= rule.minPrecision,
  )
  return ok.length === 0 ? null : Math.max(...ok.map((row) => row.veto))
}

/** Proposals per project under anonymous keys, largest first, and the largest project's share. */
function perProject(proposed, projectOf) {
  const counts = new Map()
  for (const id of proposed) counts.set(projectOf.get(id), (counts.get(projectOf.get(id)) ?? 0) + 1)
  const sorted = [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
  return {
    projects: sorted.length,
    counts: Object.fromEntries(sorted.map(([, n], i) => [`project-${i + 1}`, n])),
    largestShare: proposed.length === 0 ? null : round(sorted[0][1] / proposed.length),
  }
}

/** Frozen scoring over every item together at one veto: counts only. */
export function quietScore(input, veto) {
  const r = applyQuietProjectRule({ ...input, veto })
  const byId = new Map(input.singles.map((m) => [m.id, m]))
  const collapses = r.proposed.filter(
    (id) =>
      input.labels[id]?.slice === 'recurring-episodic' ||
      EPISODIC_TYPES.includes(byId.get(id).memoryType),
  )
  return {
    veto,
    candidates: r.candidates.length,
    archive: archiveCounts(r.proposed, input.labels),
    vetoed: r.vetoed.length,
    superseded: r.superseded.length,
    unjudged: r.unjudged.length,
    recurringEpisodicCollapses: collapses.length,
    perProject: perProject(r.proposed, new Map(input.singles.map((m) => [m.id, m.project]))),
  }
}

/** The enablement bar over a frozen score; the overall verdict needs the caller's assertion. */
export function quietBar(score, personalEvidence) {
  const all = {
    precision: { archive: score.archive },
    falseCollapses: { count: score.recurringEpisodicCollapses },
  }
  return barEvidence(all, personalEvidence === true)
}

const REF = /\b[sp]\d+(?:n\d+)?\b/g

/**
 * Digest of the server-authored question text the judge was asked (#600): each question's
 * type and instructions and each choice key with its criterion, positional refs normalised, as
 * a sorted set. The same wording gives the same digest on any candidate set.
 */
export function criteriaSha256(requests) {
  const lines = new Set()
  for (const request of requests) {
    for (const q of Object.values(request.questions)) {
      lines.add(JSON.stringify(['question', q.type, q.instructions.replace(REF, '<ref>')]))
      for (const [key, text] of Object.entries(q.criteria ?? {})) {
        lines.add(
          JSON.stringify(['criterion', key.replace(REF, '<ref>'), text.replace(REF, '<ref>')]),
        )
      }
    }
  }
  return lines.size === 0 ? null : sha256(JSON.stringify([...lines].sort()))
}

/** A gateway that records every decide() request before passing it on. */
export function recordDecide(gateway) {
  const requests = []
  const recorded = new Proxy(gateway, {
    get(target, prop) {
      if (prop === 'decide') {
        return (request, operation) => {
          requests.push(request)
          return target.decide(request, operation)
        }
      }
      const value = Reflect.get(target, prop)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  return { gateway: recorded, requests }
}

/** Refuse a selection off the pinned fixture, a sweep of any other file, and a stray assertion. */
export function assertQuietMode({ selectPath, thresholdsPath, personalEvidence }, fixture) {
  if (selectPath !== undefined && thresholdsPath !== undefined) {
    throw new Error('--select-thresholds and --thresholds cannot be combined')
  }
  if (selectPath !== undefined && !fixture) {
    throw new Error('the veto is selected only on eval/fixtures/forgetting-quiet-project.json')
  }
  if (thresholdsPath === undefined && !fixture) {
    throw new Error('the quiet-project rule scores any other file only with --thresholds')
  }
  if (personalEvidence === true && (thresholdsPath === undefined || fixture)) {
    throw new Error('--personal-evidence requires --thresholds on a file other than the fixture')
  }
}

export const QUIET_SELECTION_VERSION = 1
const ruleFields = () => plain(QUIET_PROJECT_RULE)

/**
 * Write the veto the pre-registered rule selects, with its provenance. Refuses a run that did
 * not judge every candidate, and an existing file: the first complete run selects, and a second
 * run is reported for variance without --select-thresholds.
 */
export function writeQuietSelection(path, run) {
  if (!run.complete) throw new Error('this run did not judge every candidate; it cannot select')
  const selection = {
    version: QUIET_SELECTION_VERSION,
    ...ruleFields(),
    selection: plain(VETO_SELECTION),
    source: {
      fixture: 'forgetting-quiet-project.json',
      sha256: run.sha256,
      labelsSha256: run.labelsSha256,
    },
    mode: run.mode,
    model: run.model,
    criteriaSha256: run.criteriaSha256,
    veto: selectVeto(run.sweep),
    sweep: run.sweep,
  }
  mkdirSync(dirname(path), { recursive: true })
  try {
    writeFileSync(path, `${JSON.stringify(selection, null, 2)}\n`, { flag: 'wx' })
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    throw new Error(`${path} exists: the first complete run selects; report a second without it`)
  }
  return selection.veto
}

/**
 * Read a selection file and refuse one that does not match what selection writes for the
 * pinned fixture, or that is a calibration thresholds file. The model and the criteria digest
 * are checked against the run (assertFrozenMatches). An ACCIDENT GUARD, not proof of provenance.
 */
export function loadQuietSelection(path) {
  let raw
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw new Error(`thresholds file is missing or not valid JSON: ${path}`)
  }
  const fail = (why) => {
    throw new Error(`quiet-project selection: ${why}`)
  }
  if (raw?.source?.sha256 === CALIBRATION_SHA256 || typeof raw?.rule === 'object') {
    fail('this is a calibration thresholds file, not a quiet-project selection')
  }
  if (raw?.version !== QUIET_SELECTION_VERSION) fail(`version must be ${QUIET_SELECTION_VERSION}`)
  if (raw.rule !== QUIET_PROJECT_RULE.rule) fail('rule is not quiet-project')
  if (raw.quietDays !== QUIET_PROJECT_RULE.quietDays)
    fail(`N is ${raw.quietDays}, not the pre-registered ${QUIET_PROJECT_RULE.quietDays} days`)
  for (const key of ['staleDays', 'candidateTypes']) {
    if (!isDeepStrictEqual(raw[key], ruleFields()[key])) fail(`rule ${key} is not pre-registered`)
  }
  if (!isDeepStrictEqual(raw.selection, plain(VETO_SELECTION))) fail('selection rule differs')
  if (raw.source?.sha256 !== QUIET_PROJECT_SHA256) fail('not selected on the pinned fixture')
  if (raw.source.labelsSha256 !== QUIET_PROJECT_LABELS_SHA256) fail('not the pinned label checksum')
  if (typeof raw.model !== 'string') fail('model must be a string')
  if (!/^[0-9a-f]{64}$/.test(raw.criteriaSha256 ?? '')) fail('criteriaSha256 must be a digest')
  if (!(raw.veto === null || THRESHOLD_GRID.includes(raw.veto))) fail('veto must be null or swept')
  return raw
}

/** Refuse a frozen run whose judge model or question text differs from the selection's. */
export function assertFrozenMatches(frozen, model, criteria) {
  if (frozen.model !== model) {
    throw new Error(`the veto was selected with model ${frozen.model}; this run used ${model}`)
  }
  if (frozen.criteriaSha256 !== criteria) {
    throw new Error('the judge was asked different criteria text than when the veto was selected')
  }
}

function countBy(xs, key) {
  const counts = {}
  for (const x of xs) counts[x[key]] = (counts[x[key]] ?? 0) + 1
  return counts
}

/**
 * Run the pass over the rule's candidates in a golden file and apply the rule. Only step-1
 * candidates are sent to the judge, as the rule's candidate query would send them. Returns
 * `{ skipped }` when --live has no credentials, else the metrics written to `outPath`.
 */
export async function runQuietProjectEval(options = {}) {
  const goldenPath = options.goldenPath ?? QUIET_PROJECT_GOLDEN
  const golden = prepareQuietGolden(loadGolden(goldenPath, QUIET_SLICES))
  const sha256 = fileSha256(goldenPath)
  const fixture = sha256 === QUIET_PROJECT_SHA256
  assertQuietMode(options, fixture)
  const frozen =
    options.thresholdsPath === undefined ? null : loadQuietSelection(options.thresholdsPath)
  const run = await judgeCandidates(golden, options)
  if (run.skipped) return run
  const model = run.staged[0]?.model ?? null
  const criteria = criteriaSha256(run.requests)
  if (frozen) assertFrozenMatches(frozen, model, criteria)
  const metrics = quietMetrics({ golden, sha256, fixture, run, model, criteria, frozen })
  if (frozen && !fixture) {
    metrics.barEvidence = quietBar(metrics.quietProject.scoring, options.personalEvidence)
  }
  if (options.selectPath !== undefined) {
    const { sweep } = metrics.quietProject
    const selection = { ...metrics.golden, mode: run.mode, model, criteriaSha256: criteria }
    metrics.selected = {
      veto: writeQuietSelection(options.selectPath, {
        ...selection,
        complete: run.complete,
        sweep,
      }),
    }
  }
  const outPath = options.outPath ?? DEFAULT_OUT
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, `${JSON.stringify(metrics, null, 2)}\n`)
  return metrics
}

/**
 * Run the shipped pass over the rule's candidates only, as the rule's candidate query would
 * return them, recording every question the judge is asked (for the criteria digest).
 */
async function judgeCandidates(golden, options) {
  const judge = await createGateway({
    live: options.live === true,
    answersPath: options.answersPath ?? QUIET_PROJECT_FAKE_ANSWERS,
    env: options.env ?? process.env,
  })
  if (judge.skipReason) return { skipped: judge.skipReason }
  const asked = recordDecide(judge.gateway)
  const { runForgettingPass } = await import('@3ngram/core')
  const { repo, staged } = createFixtureRepo({
    singles: golden.ruleCandidates,
    neighbours: golden.candidates.neighbours,
    pairs: [],
  })
  const pass = await runForgettingPass(EVAL_USER, { gateway: asked.gateway, repo, now: golden.now })
  if (judge.answerRefs) {
    assertAnswersMatchQuestions(
      judge.answerRefs,
      asked.requests.map((request) => ({ request })),
    )
  }
  // Only a run that judged every candidate may select.
  const complete =
    pass.stopped === undefined &&
    pass.skipped === 0 &&
    staged.length === golden.ruleCandidates.length
  return { mode: judge.mode, pass, staged, requests: asked.requests, complete }
}

/** The out file: counts, hashes and scores only, never a topic, content or project name. */
function quietMetrics({ golden, sha256, fixture, run, model, criteria, frozen }) {
  const input = {
    singles: golden.candidates.singles,
    now: golden.now,
    verdicts: run.staged,
    labels: golden.labels,
  }
  const labels = Object.values(golden.labels)
  return {
    version: 2,
    reportOnly: true,
    rule: QUIET_PROJECT_RULE.rule,
    mode: run.mode,
    model,
    golden: {
      sha256,
      labelsSha256: labelsSha256(golden.labels),
      fixture,
      memories: memoryTypes(golden.candidates).size,
      labels: labels.length,
      bySlice: Object.fromEntries(
        QUIET_SLICES.map((s) => [s, labels.filter((l) => l.slice === s).length]),
      ),
    },
    pass: run.pass,
    quietProject: {
      rule: ruleFields(),
      criteriaSha256: criteria,
      candidates: golden.ruleCandidates.length,
      verdicts: countBy(run.staged, 'action'),
      // Frozen scoring carries no sweep, so nothing in it can feed a new selection.
      ...(frozen
        ? {
            frozen: { veto: frozen.veto, model: frozen.model, source: frozen.source },
            scoring: quietScore(input, frozen.veto),
          }
        : { selection: plain(VETO_SELECTION), sweep: vetoSweep(input) }),
    },
  }
}
