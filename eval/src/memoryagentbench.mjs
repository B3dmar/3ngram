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
//   - rank the haystack sessions by lexical token-overlap with recency
//     tie-breaking (lexicalRank — the default, offline stand-in), or swap in
//     --retriever bm25 (offline BM25Okapi) or --retriever real (Phase-1B
//     product retrieval path via retriever.mjs, with optional EVAL_EMBED_CACHE
//     and clean exit-0 skip when DB/embedding env vars are absent),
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
//                 score over the decoded rows with the selected retriever,
//                 emitting content-free accuracy metrics plus integrity metadata.
//
// Usage:
//   node eval/src/memoryagentbench.mjs [--fixture memoryagentbench-subset] [--retriever lexical|bm25|real] [--json]
//   node eval/src/memoryagentbench.mjs --download [--subset conflict-resolution] [--retriever lexical|bm25|real] [--force] [--json]
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ContentFreeError, safeErrorField } from './content-free-error.mjs'
import { ensureMemoryAgentBenchSubset, MAB_SUBSETS } from './download.mjs'
import { parseFlag } from './lib.mjs'
import { readMabParquetFile } from './mab-parquet.mjs'
import {
  lexicalRank,
  mabLexicalRetriever,
  parseRetrieverFlag,
  prepareItemsFor,
  resolveEvalRetriever,
  resolveMabRetriever,
} from './mab-retriever.mjs'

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
    throw new ContentFreeError(`fixture not found: ${safeErrorField(name) ?? 'invalid'}`)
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

function evaluateTopSession(instance, top) {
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
  return evaluateTopSession(instance, ranked[0])
}

/** Async counterpart to scoreInstance for pluggable retrievers ({ rankSessions }). */
async function scoreInstanceWithRetriever(instance, retriever) {
  if (instance.haystack_sessions.length === 0) {
    return { correct: false, predictedSessionId: null }
  }
  const ranked = await retriever.rankSessions(instance.question, instance.haystack_sessions)
  return evaluateTopSession(instance, ranked[0])
}

function formatOracleResult(instances, perSubset, correctTotal, { fixture, retrieverName }) {
  const n = instances.length || 1
  return {
    harness: 'memoryagentbench-advisory',
    tier: 'advisory',
    fixture,
    ...(retrieverName ? { retriever: retrieverName } : {}),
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
  return formatOracleResult(instances, perSubset, correctTotal, { fixture })
}

/** Async oracle over a pluggable retriever ({ name, rankSessions }). */
async function runAccuracyOracleWithRetriever(dataset, { fixture, retriever }) {
  const instances = dataset.instances ?? []
  const perSubset = {}
  let correctTotal = 0
  for (const inst of instances) {
    const subset = inst.subset ?? 'unknown'
    perSubset[subset] ??= { n: 0, correct: 0 }
    perSubset[subset].n++
    const { correct } = await scoreInstanceWithRetriever(inst, retriever)
    if (correct) {
      correctTotal++
      perSubset[subset].correct++
    }
  }
  return formatOracleResult(instances, perSubset, correctTotal, {
    fixture,
    retrieverName: retriever.name,
  })
}

/**
 * Score a dataset through the resolved retriever following the LongMemEval
 * real-retriever lifecycle: prefill cache, score, always finish/save in
 * finally, and attach embedding_cache + lexical_baseline for real runs.
 */
async function scoreDatasetWithRetriever(dataset, { fixture, retriever }) {
  const instances = dataset.instances ?? []
  let result
  try {
    await retriever.prepare?.(prepareItemsFor(instances))
    result = await runAccuracyOracleWithRetriever(dataset, { fixture, retriever })
  } finally {
    retriever.finish?.()
  }
  if (retriever.name !== 'real') return result
  const cache = retriever.stats?.()
  const baseline = runAccuracyOracle(dataset, { fixture, rank: lexicalRank })
  return {
    ...result,
    ...(cache === undefined ? {} : { embedding_cache: cache }),
    lexical_baseline: { metrics: baseline.metrics, by_subset: baseline.by_subset },
  }
}

function validateTargets(targets) {
  for (const name of targets) {
    if (!MAB_SUBSETS.includes(name)) {
      const safeName = safeErrorField(name) ?? 'invalid'
      throw new ContentFreeError(
        `unknown MAB subset: ${safeName} (known: ${MAB_SUBSETS.join(', ')})`,
      )
    }
  }
}

async function loadDownloadInstances(targets, { force, log }, deps) {
  const ensureSubset = deps.ensureSubset ?? ensureMemoryAgentBenchSubset
  const readParquet = deps.readParquet ?? readMabParquetFile
  const allInstances = []
  const integrity = {}
  for (const name of targets) {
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
  return { allInstances, integrity }
}

/** Score a loaded synthetic/custom fixture dataset with the selected retriever. */
async function runFixtureEval(
  dataset,
  { fixture = 'memoryagentbench-subset', retriever: retrieverOption, env = process.env } = {},
  deps = {},
) {
  const { retrieverName, retriever, skipReason } = await resolveEvalRetriever(
    retrieverOption,
    env,
    deps,
  )
  if (!retriever) {
    return {
      harness: 'memoryagentbench-advisory',
      tier: 'advisory',
      fixture,
      skipped: true,
      retriever: retrieverName,
      skip_reason: skipReason,
    }
  }
  return scoreDatasetWithRetriever(dataset, { fixture, retriever })
}

/**
 * Download, verify, decode, and score one or more official MAB parquet subsets.
 * Returns a single content-free metrics object (overall accuracy, per-subset
 * accuracy, questions_scored, and per-subset integrity metadata), or a clean
 * skipped result when --retriever real lacks DB/embedding credentials.
 */
async function runDownloadEval(
  targets,
  { force = false, log = () => {}, retriever: retrieverOption, env = process.env } = {},
  deps = {},
) {
  validateTargets(targets)
  const { retrieverName, retriever, skipReason } = await resolveEvalRetriever(
    retrieverOption,
    env,
    deps,
  )
  if (!retriever) {
    return {
      harness: 'memoryagentbench-advisory',
      tier: 'advisory',
      source: 'download',
      skipped: true,
      retriever: retrieverName,
      skip_reason: skipReason,
    }
  }
  const { allInstances, integrity } = await loadDownloadInstances(targets, { force, log }, deps)
  const oracle = await scoreDatasetWithRetriever(
    { instances: allInstances },
    { fixture: 'official-parquet', retriever },
  )
  return {
    harness: oracle.harness,
    tier: oracle.tier,
    source: 'download',
    decoded: true,
    retriever: oracle.retriever,
    subsets: targets,
    questions_scored: oracle.instances,
    overall: { accuracy: oracle.metrics.accuracy },
    metrics: oracle.metrics,
    by_subset: oracle.by_subset,
    ...(oracle.embedding_cache === undefined ? {} : { embedding_cache: oracle.embedding_cache }),
    ...(oracle.lexical_baseline === undefined ? {} : { lexical_baseline: oracle.lexical_baseline }),
    integrity,
  }
}

function handleResult(result) {
  if (result.skipped) {
    process.stderr.write(
      `--retriever=${result.retriever}: SKIP — ${result.skip_reason}. Advisory only; exiting 0.\n`,
    )
    return
  }
  process.stderr.write(`retriever: ${result.retriever}\n`)
  emit(result)
}

/**
 * Default CLI harness. Kept behind a direct-execution guard so importing this
 * module (for unit tests / helper reuse of the exported oracle fns) stays
 * side-effect-free: no metrics JSON on stdout, no process.exit(2) from a
 * missing fixture killing the importing process.
 */
async function main() {
  const retrieverOption = parseRetrieverFlag(args)
  try {
    if (args.includes('--download')) {
      const subsetGiven = args.some((a) => a === '--subset' || a.startsWith('--subset='))
      const targets = subsetGiven ? [flag('subset', '')] : MAB_SUBSETS
      const result = await runDownloadEval(targets, {
        force: args.includes('--force'),
        log: (msg) => process.stderr.write(msg),
        retriever: retrieverOption,
      })
      handleResult(result)
      return
    }
    const fixtureName = flag('fixture', 'memoryagentbench-subset')
    const dataset = loadFixture(fixtureName)
    const result = await runFixtureEval(dataset, {
      fixture: fixtureName,
      retriever: retrieverOption,
    })
    handleResult(result)
  } catch (err) {
    const errName = safeErrorField(err instanceof Error ? err.name : null) ?? 'Error'
    const message =
      err instanceof ContentFreeError
        ? err.message
        : `memoryagentbench: evaluation failed (${errName})`
    process.stderr.write(`${message}\n`)
    process.exit(2)
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main()
}

export {
  answerEvidence,
  containsAnswer,
  lexicalRank,
  mabLexicalRetriever,
  parseRetrieverFlag,
  resolveMabRetriever,
  runAccuracyOracle,
  runAccuracyOracleWithRetriever,
  runDownloadEval,
  runFixtureEval,
  scoreDatasetWithRetriever,
  scoreInstance,
  scoreInstanceWithRetriever,
}
