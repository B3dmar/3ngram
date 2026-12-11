// SPDX-License-Identifier: Apache-2.0
// MemoryAgentBench (MAB) advisory eval.
//
// ADVISORY ONLY — this harness never gates a PR. The blocking golden-set gate
// lives in run.mjs and is untouched. The nightly workflow (eval-nightly.yml)
// runs this; failures open/update a tracking issue and report via STEP_SUMMARY.
// It never blocks merges (≥4 weeks of stability before any blocking
// consideration).
//
// MAB measures two subsets — Conflict Resolution (detect + overwrite
// outdated facts so only the newest valid value is returned) and Test-Time
// Learning (ingest a user-supplied rule/label mid-dialogue, then apply it). The
// metric SHAPE DIFFERS from LongMemEval: it is ACCURACY-OVER-TURNS (did the
// agent answer correctly after ingesting the turns), NOT session_recall@k / MRR.
// So this emits a NEW per-run JSON metrics shape (accuracy per subset + overall)
// rather than the LongMemEval oracle output.
//
// Default path is the deterministic, zero-dep, offline accuracy oracle:
//   - rank the haystack sessions by lexical token-overlap with the question
//     (lib.rankSessions — the same swappable stand-in the LongMemEval oracle
//     uses; swap for the real Phase-1B retriever when it lands),
//   - extract the predicted answer text from the answer-bearing turns of the
//     best-ranked session,
//   - mark the question correct iff the gold answer is contained in that text.
// Conflict Resolution is scored against the NEWEST answer-bearing session
// (answer_session_ids), so returning a superseded value is a miss by
// construction — exactly the contradiction-handling signal the subset exists
// for.
//
// Slices:
//   (default)   : deterministic offline accuracy oracle over the synthetic,
//                 license-clean subset fixture (memoryagentbench-subset.json).
//   --download  : fetch + integrity-verify the OFFICIAL upstream subset parquet
//                 files (Conflict Resolution + Test-Time Learning) into a
//                 gitignored cache (download.mjs ensureMemoryAgentBenchSubset),
//                 decode them with the zero-dep reader (mab-parquet.mjs), and
//                 run runAccuracyOracle over the decoded rows, emitting
//                 content-free accuracy metrics plus integrity metadata.
//
// Usage:
//   node eval/src/memoryagentbench.mjs [--fixture memoryagentbench-subset] [--json]
//   node eval/src/memoryagentbench.mjs --download [--subset conflict-resolution] [--force] [--json]
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ContentFreeError, safeErrorField } from './content-free-error.mjs'
import { ensureMemoryAgentBenchSubset, MAB_SUBSETS } from './download.mjs'
import { parseFlag, rankSessions, sessionText, tokenize } from './lib.mjs'
import { readMabParquetFile } from './mab-parquet.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const fixtures = join(here, '../fixtures')
const args = process.argv.slice(2)

const flag = (name, fallback) => parseFlag(args, name, fallback)
const asJson = args.includes('--json')

function emit(result) {
  process.stdout.write(`${JSON.stringify(result, null, asJson ? 0 : 2)}\n`)
}

function loadFixture(name) {
  const path = join(fixtures, `${name}.json`)
  if (!existsSync(path)) {
    process.stderr.write(`fixture not found: ${path}\n`)
    process.exit(2)
  }
  return JSON.parse(readFileSync(path, 'utf8'))
}

/**
 * Concatenated text of a session's answer-bearing turns (has_answer === true).
 * This is the agent's evidence window: the offline oracle "answers" from the
 * best-ranked session's answer-bearing content, never from the full haystack.
 */
function answerEvidence(session) {
  const flagged = session.turns.filter((t) => t.has_answer)
  return (flagged.length > 0 ? flagged : session.turns).map((t) => t.content).join(' ')
}

const REGEX_SPECIAL = /[.*+?^${}()|[\]\\]/g
const LEADING_ALNUM = /^[\p{L}\p{N}]/u
const TRAILING_ALNUM = /[\p{L}\p{N}]$/u

/**
 * Case/whitespace-insensitive containment with Unicode alphanumeric boundaries
 * when `answer` starts or ends with a letter/digit, preventing short numeric
 * labels (e.g. "4") from false-matching inside larger numbers (e.g. "14").
 */
function containsAnswer(text, answer) {
  if (typeof text !== 'string' || typeof answer !== 'string') return false
  const norm = (s) => s.toLowerCase().replace(/\s+/g, ' ').trim()
  const normAnswer = norm(answer)
  if (!normAnswer) return false
  const escaped = normAnswer.replace(REGEX_SPECIAL, '\\$&')
  const lead = LEADING_ALNUM.test(normAnswer) ? '(?<![\\p{L}\\p{N}])' : ''
  const trail = TRAILING_ALNUM.test(normAnswer) ? '(?![\\p{L}\\p{N}])' : ''
  return new RegExp(`${lead}${escaped}${trail}`, 'u').test(norm(text))
}

/**
 * Deterministic accuracy-over-turns oracle for one instance. Ranks sessions by
 * the injected `rank` fn (lexical default), extracts the predicted answer from
 * the top-ranked session's answer-bearing turns, and scores a hit iff any gold
 * answer is contained there AND (when the instance declares answer_session_ids)
 * the top-ranked session is one of the gold answer-bearing sessions. The
 * answer_session_ids guard is what gives Conflict Resolution its semantics: a
 * stale/distractor session that out-ranks the true answer session but still
 * mentions the gold string is a MISS, not a false hit. Returns
 * { correct, predictedSessionId }.
 */
function scoreInstance(instance, rank) {
  const ranked = rank(instance.question, instance.haystack_sessions)
  const top = ranked[0]
  if (!top) return { correct: false, predictedSessionId: null }
  const session = instance.haystack_sessions.find((s) => s.session_id === top.session_id)
  const evidence = session ? answerEvidence(session) : ''
  const answerSessionIds = instance.answer_session_ids
  const inGoldSession =
    !Array.isArray(answerSessionIds) || answerSessionIds.includes(top.session_id)
  const answers = Array.isArray(instance.answer) ? instance.answer : [instance.answer]
  const matched = answers.some((gold) => containsAnswer(evidence, gold))
  return {
    correct: inGoldSession && matched,
    predictedSessionId: top.session_id,
  }
}

/**
 * Run the accuracy oracle over a MAB-shaped dataset. Emits the NEW MAB metrics
 * shape: overall accuracy plus per-subset accuracy (conflict-resolution /
 * test-time-learning). IDs/counts/scores ONLY — never haystack content
 * (hard rule 6): the emitted object carries no turn text.
 */
function runAccuracyOracle(dataset, { fixture, rank }) {
  const instances = dataset.instances ?? []
  const perSubset = {}
  let correctTotal = 0
  for (const inst of instances) {
    const subset = inst.subset ?? 'unknown'
    perSubset[subset] ??= { n: 0, correct: 0 }
    perSubset[subset].n++
    const { correct } = scoreInstance(inst, rank)
    if (correct) {
      correctTotal++
      perSubset[subset].correct++
    }
  }
  const n = instances.length || 1
  return {
    harness: 'memoryagentbench-advisory',
    tier: 'advisory',
    fixture,
    subsets: MAB_SUBSETS,
    instances: instances.length,
    metrics: {
      accuracy: +(correctTotal / n).toFixed(4),
    },
    by_subset: Object.fromEntries(
      Object.entries(perSubset).map(([s, v]) => [
        s,
        { instances: v.n, accuracy: +(v.correct / (v.n || 1)).toFixed(4) },
      ]),
    ),
  }
}

const SESSION_INDEX_CACHE = new WeakMap()
const INDEX_THRESHOLD = 64

function isBetterSession(a, b) {
  const da = a.session_date ?? ''
  const db = b.session_date ?? ''
  if (da !== db) return da.localeCompare(db) > 0
  return a.session_id.localeCompare(b.session_id) < 0
}

function getSessionIndex(sessions) {
  let cached = SESSION_INDEX_CACHE.get(sessions)
  if (cached) return cached
  const postings = new Map()
  let defaultBest = 0
  for (let i = 0; i < sessions.length; i++) {
    if (i > 0 && isBetterSession(sessions[i], sessions[defaultBest])) defaultBest = i
    const counts = new Map()
    for (const tok of tokenize(sessionText(sessions[i]))) {
      counts.set(tok, (counts.get(tok) ?? 0) + 1)
    }
    for (const [tok, count] of counts) {
      let list = postings.get(tok)
      if (!list) {
        list = []
        postings.set(tok, list)
      }
      list.push(i, count)
    }
  }
  cached = { postings, defaultBest }
  SESSION_INDEX_CACHE.set(sessions, cached)
  return cached
}

function indexedLexicalTop(question, sessions) {
  const index = getSessionIndex(sessions)
  const scores = new Map()
  for (const tok of new Set(tokenize(question))) {
    const list = index.postings.get(tok)
    if (!list) continue
    for (let j = 0; j < list.length; j += 2) {
      const si = list[j]
      scores.set(si, (scores.get(si) ?? 0) + list[j + 1])
    }
  }
  if (scores.size === 0) return [{ session_id: sessions[index.defaultBest].session_id, score: 0 }]
  let bestIdx = -1
  let bestScore = -1
  for (const [si, score] of scores) {
    if (
      score > bestScore ||
      (score === bestScore && isBetterSession(sessions[si], sessions[bestIdx]))
    ) {
      bestIdx = si
      bestScore = score
    }
  }
  return [{ session_id: sessions[bestIdx].session_id, score: bestScore }]
}

/**
 * MAB lexical stand-in: rank sessions by token-overlap (lib.rankSessions, shared
 * with the LongMemEval oracle so swapping in the real Phase-1B retriever (#77)
 * is the same one-line change), then break ties by RECENCY — newest
 * `session_date` first. Recency tie-breaking is the Conflict Resolution
 * semantic: when an old and a new session mention the same fact with equal
 * lexical overlap, the agent must return the NEWEST value, not the stale one.
 * For large shared haystacks (official MAB parquets up to 18k sessions/row), a
 * WeakMap-cached inverted index yields the exact same top session in O(postings).
 */
function lexicalRank(question, sessions) {
  if (sessions.length === 0) return []
  if (sessions.length > INDEX_THRESHOLD) return indexedLexicalTop(question, sessions)
  const dateById = new Map(sessions.map((s) => [s.session_id, s.session_date ?? '']))
  return rankSessions(question, sessions).sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    const da = dateById.get(a.session_id) ?? ''
    const db = dateById.get(b.session_id) ?? ''
    if (da !== db) return db.localeCompare(da) // newer date first
    return a.session_id.localeCompare(b.session_id) // stable final tiebreak
  })
}

/**
 * Download, verify, decode, and score one or more official MAB parquet subsets.
 * Returns a single content-free metrics object (overall accuracy, per-subset
 * accuracy, questions_scored, and per-subset integrity metadata).
 */
async function runDownloadEval(targets, { force = false, log = () => {} } = {}, deps = {}) {
  const ensureSubset = deps.ensureSubset ?? ensureMemoryAgentBenchSubset
  const readParquet = deps.readParquet ?? readMabParquetFile
  const rank = deps.rank ?? lexicalRank
  const allInstances = []
  const integrity = {}
  for (const name of targets) {
    if (!MAB_SUBSETS.includes(name)) {
      const safeName = safeErrorField(name) ?? 'invalid'
      throw new ContentFreeError(
        `unknown MAB subset: ${safeName} (known: ${MAB_SUBSETS.join(', ')})`,
      )
    }
    const dl = await ensureSubset(name, { force })
    log(
      `mab ${name} ${dl.cached ? 'cached' : 'downloaded'} (${dl.bytes} bytes${dl.sha256 ? `, sha256 ${dl.sha256}` : ''}) from ${dl.url}\n`,
    )
    const decoded = readParquet(dl.path, { subset: name })
    for (const inst of decoded.instances) allInstances.push(inst)
    integrity[name] = {
      bytes: dl.bytes,
      sha256: dl.sha256,
      cached: dl.cached,
      rows: decoded.rows,
      questions: decoded.instances.length,
    }
  }
  const oracle = runAccuracyOracle(
    { instances: allInstances },
    { fixture: 'official-parquet', rank },
  )
  return {
    harness: oracle.harness,
    tier: oracle.tier,
    source: 'download',
    decoded: true,
    subsets: targets,
    questions_scored: oracle.instances,
    overall: { accuracy: oracle.metrics.accuracy },
    metrics: oracle.metrics,
    by_subset: oracle.by_subset,
    integrity,
  }
}

/**
 * Default CLI harness. Kept behind a direct-execution guard so importing this
 * module (for unit tests / helper reuse of the exported oracle fns) stays
 * side-effect-free: no metrics JSON on stdout, no process.exit(2) from a
 * missing fixture killing the importing process.
 */
async function main() {
  if (args.includes('--download')) {
    const subset = flag('subset', undefined)
    const targets = subset ? [subset] : MAB_SUBSETS
    try {
      const result = await runDownloadEval(targets, {
        force: args.includes('--force'),
        log: (msg) => process.stderr.write(msg),
      })
      emit(result)
    } catch (err) {
      const message =
        err instanceof ContentFreeError
          ? err.message
          : 'memoryagentbench: download or parquet decode failed'
      process.stderr.write(`${message}\n`)
      process.exit(2)
    }
  } else {
    const fixtureName = flag('fixture', 'memoryagentbench-subset')
    const dataset = loadFixture(fixtureName)
    emit(runAccuracyOracle(dataset, { fixture: fixtureName, rank: lexicalRank }))
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main()
}

export {
  answerEvidence,
  containsAnswer,
  lexicalRank,
  runAccuracyOracle,
  runDownloadEval,
  scoreInstance,
}
