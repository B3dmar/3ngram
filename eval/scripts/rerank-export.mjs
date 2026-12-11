// SPDX-License-Identifier: Apache-2.0
// Offline candidate exporter for GPU cross-encoder rerank spikes (#609).
//
// ADVISORY ONLY: deterministic for offline retrievers, zero new deps. Ranks each
// non-abstention LongMemEval question's haystack with a retriever (`bm25`,
// `lexical`, or `real`) and writes top-k `{ query, candidates, candidate_scores }`
// records to JSONL for offline GPU cross-encoder reranking and score blending.
//
// Safety (hard rule 6 + upstream dataset license):
//   - Refuses `--out` inside tracked repository directories: only paths under
//     `eval/.cache/` (gitignored) or outside the repository root are allowed.
//   - Prints ONLY content-free JSON counts to stdout — never dataset text.
//
// Usage:
//   node eval/scripts/rerank-export.mjs --out /tmp/pairs.jsonl \
//     [--fixture longmemeval-s-subset] [--retriever bm25|lexical|real] \
//     [--protocol answer-ids|upstream|paper] [--top-k 25]
//   node eval/scripts/rerank-export.mjs --download [--dataset s|m] \
//     [--sample longmemeval-s-sample-50] [--retriever bm25|lexical|real] \
//     --out eval/.cache/pairs.jsonl
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bm25Scores, rankByScore, spaceTokens, userTurnsText } from '../src/bm25.mjs'
import { ContentFreeError } from '../src/content-free-error.mjs'
import { CACHE_DIR, ensureDataset, readJsonArray } from '../src/download.mjs'
import {
  abilityOf,
  isAbstention,
  normalizeQuestions,
  parseFlag,
  parsePathFlag,
  rankSessions,
  sessionText,
} from '../src/lib.mjs'
import { PROTOCOLS } from '../src/retrieval-metrics.mjs'
import { resolveRetriever } from '../src/retriever.mjs'
import { applySample } from '../src/sample.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const fixturesDir = join(here, '../fixtures')
export const REPO_ROOT = resolve(here, '../..')
export const EXPORT_RETRIEVERS = Object.freeze(['lexical', 'bm25', 'real'])
export const EXPORT_DATASETS = Object.freeze(['s', 'm'])

/** Resolve symlinks on the deepest existing ancestor so path checks cannot be bypassed. */
function resolveCanonicalPath(targetPath) {
  const abs = resolve(targetPath)
  const pending = []
  let current = abs
  while (!existsSync(current)) {
    const parent = dirname(current)
    if (parent === current) break
    pending.unshift(relative(parent, current))
    current = parent
  }
  const base = existsSync(current) ? realpathSync(current) : current
  return pending.length > 0 ? join(base, ...pending) : base
}

/** True when `child` is `parent` or a descendant of `parent`. */
function isInsideDir(child, parent) {
  const rel = relative(parent, child)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/**
 * Refuse writing exported dataset text into tracked repository directories.
 * Only paths strictly inside `eval/.cache/` or outside `repoRoot` are allowed.
 */
export function assertSafeExportPath(outPath, { repoRoot = REPO_ROOT, cacheDir = CACHE_DIR } = {}) {
  if (typeof outPath !== 'string' || outPath.trim() === '') {
    throw new ContentFreeError('--out is required')
  }
  const canonicalTarget = resolveCanonicalPath(outPath)
  const canonicalRoot = resolveCanonicalPath(repoRoot)
  const canonicalCache = resolveCanonicalPath(cacheDir)
  if (!isInsideDir(canonicalTarget, canonicalRoot)) return canonicalTarget
  if (isInsideDir(canonicalTarget, canonicalCache) && canonicalTarget !== canonicalCache) {
    return canonicalTarget
  }
  throw new ContentFreeError(
    '--out refused: write only under eval/.cache/ or outside the repository root',
  )
}

/** Attach session text and validate finite numeric scores for ranked `{ session_id, score }` hits. */
function attachSessionText(ranked, sessions, qid) {
  const textQueues = new Map()
  for (const s of sessions) {
    const list = textQueues.get(s.session_id) ?? []
    list.push(sessionText(s))
    textQueues.set(s.session_id, list)
  }
  return ranked.map((r) => {
    if (typeof r.score !== 'number' || !Number.isFinite(r.score)) {
      throw new ContentFreeError(`${qid}: retriever emitted non-finite score`)
    }
    const list = textQueues.get(r.session_id)
    const text = list && list.length > 1 ? list.shift() : (list?.[0] ?? '')
    return { session_id: r.session_id, score: r.score, text }
  })
}

/** Rank a question's haystack sessions synchronously (`bm25` or `lexical`). */
function rankSessionsWithText(retrieverName, question, sessions, qid) {
  if (sessions.length === 0) return []
  if (retrieverName === 'bm25') {
    const docs = sessions.map((s) => spaceTokens(userTurnsText(s)))
    const scores = bm25Scores(docs, spaceTokens(question))
    return rankByScore(scores).map((i) => ({
      session_id: sessions[i].session_id,
      score: scores[i],
      text: sessionText(sessions[i]),
    }))
  }
  return attachSessionText(rankSessions(question, sessions), sessions, qid)
}

function buildExportRowFromTop(q, top, rule) {
  const goldSessionIds = rule.gold(q)
  const candidateSessionIds = top.map((c) => c.session_id)
  const candidateScores = top.map((c) => c.score)
  const goldSet = new Set(goldSessionIds)
  const firstGold = candidateSessionIds.findIndex((id) => goldSet.has(id))
  return {
    question_id: q.question_id,
    ability: abilityOf(q),
    gold_session_ids: goldSessionIds,
    candidate_session_ids: candidateSessionIds,
    candidate_scores: candidateScores,
    gold_index: firstGold === -1 ? null : firstGold,
    query: q.question,
    candidates: top.map((c) => c.text),
  }
}

function validateExportOptions(retriever, protocol, topK) {
  if (!EXPORT_RETRIEVERS.includes(retriever)) {
    throw new ContentFreeError(
      `unknown --retriever '${retriever}': expected ${EXPORT_RETRIEVERS.join(' or ')}`,
    )
  }
  const rule = Object.hasOwn(PROTOCOLS, protocol) ? PROTOCOLS[protocol] : undefined
  if (!rule) {
    throw new ContentFreeError(
      `unknown --protocol '${protocol}': expected ${Object.keys(PROTOCOLS).join(' or ')}`,
    )
  }
  if (!Number.isInteger(topK) || topK <= 0) {
    throw new ContentFreeError('--top-k must be a positive integer')
  }
  return rule
}

function selectExportQuestions(questions, rule) {
  const selected = []
  let abstentionSkipped = 0
  let noTargetSkipped = 0
  for (const q of questions) {
    if (!rule.scoresAbstention && isAbstention(q.question_id)) {
      abstentionSkipped++
      continue
    }
    if (!rule.scores(q)) {
      noTargetSkipped++
      continue
    }
    selected.push(q)
  }
  return { selected, abstentionSkipped, noTargetSkipped }
}

/**
 * Build JSONL export rows synchronously for offline retrievers (`bm25`, `lexical`).
 * Follows the protocol's abstention and target rules (`answer-ids` and `upstream`
 * skip abstention questions; `paper` scores every question as published).
 */
export function exportRerankRows(
  questions,
  { retriever = 'bm25', protocol = 'answer-ids', topK = 25 } = {},
) {
  const rule = validateExportOptions(retriever, protocol, topK)
  if (retriever === 'real') {
    throw new ContentFreeError("retriever 'real' requires exportRerankRowsAsync")
  }
  const { selected, abstentionSkipped, noTargetSkipped } = selectExportQuestions(questions, rule)
  const rows = selected.map((q) => {
    const top = rankSessionsWithText(
      retriever,
      q.question,
      q.haystack_sessions,
      q.question_id,
    ).slice(0, topK)
    return buildExportRowFromTop(q, top, rule)
  })
  return {
    rows,
    summary: {
      exported: rows.length,
      abstention_skipped: abstentionSkipped,
      no_target_skipped: noTargetSkipped,
      retriever,
      protocol,
      top_k: topK,
    },
  }
}

/**
 * Resolve an async retriever (including `--retriever real` via `retriever.mjs`,
 * honoring `EVAL_EMBED_CACHE`) and fail closed with a ContentFreeError if missing.
 */
export async function resolveExportRetriever(
  retrieverName,
  { env = process.env, resolveRetrieverImpl = resolveRetriever } = {},
) {
  if (retrieverName !== 'real') return null
  const { retriever, skipReason } = await resolveRetrieverImpl('real', env)
  if (!retriever) {
    throw new ContentFreeError(`--retriever=real skipped: ${skipReason ?? 'unavailable'}`)
  }
  return retriever
}

/**
 * Build JSONL export rows asynchronously for any retriever (`bm25`, `lexical`, or
 * `real` / injected `retrieverInstance`). Calls `prepare`/`finish` on the real
 * retriever so `EVAL_EMBED_CACHE` prefills and saves cleanly.
 */
export async function exportRerankRowsAsync(
  questions,
  {
    retriever = 'bm25',
    protocol = 'answer-ids',
    topK = 25,
    retrieverInstance = null,
    env = process.env,
    resolveRetrieverImpl = resolveRetriever,
  } = {},
) {
  const rule = validateExportOptions(retriever, protocol, topK)
  if (retriever !== 'real' && !retrieverInstance) {
    return exportRerankRows(questions, { retriever, protocol, topK })
  }
  const active =
    retrieverInstance ?? (await resolveExportRetriever(retriever, { env, resolveRetrieverImpl }))
  const { selected, abstentionSkipped, noTargetSkipped } = selectExportQuestions(questions, rule)
  const rows = []
  try {
    await active.prepare?.(selected)
    for (const q of selected) {
      const ranked =
        q.haystack_sessions.length === 0
          ? []
          : await active.rankSessions(q.question, q.haystack_sessions)
      const top = attachSessionText(ranked, q.haystack_sessions, q.question_id).slice(0, topK)
      rows.push(buildExportRowFromTop(q, top, rule))
    }
  } finally {
    active.finish?.()
  }
  const cacheStats = active.stats?.()
  return {
    rows,
    summary: {
      exported: rows.length,
      abstention_skipped: abstentionSkipped,
      no_target_skipped: noTargetSkipped,
      retriever,
      protocol,
      top_k: topK,
      ...(cacheStats === undefined ? {} : { embedding_cache: cacheStats }),
    },
  }
}

function flagGiven(args, name) {
  return args.some((a) => a === `--${name}` || a.startsWith(`--${name}=`))
}

function requiredFlagValue(args, name, fallback) {
  return flagGiven(args, name) ? parseFlag(args, name, '') : fallback
}

function loadFixtureJson(name) {
  const path = join(fixturesDir, `${name}.json`)
  if (!existsSync(path)) throw new ContentFreeError(`fixture not found: ${name}`)
  return JSON.parse(readFileSync(path, 'utf8'))
}

function loadSampleFile(value) {
  if (!value.endsWith('.json')) return loadFixtureJson(value)
  if (!existsSync(value)) throw new ContentFreeError(`sample not found: ${value}`)
  return JSON.parse(readFileSync(value, 'utf8'))
}

function parseFlagPath(args, name) {
  try {
    return parsePathFlag(args, name)
  } catch (err) {
    throw new ContentFreeError(err instanceof Error ? err.message : `--${name} needs a path`)
  }
}

function parseCliArgs(args) {
  const download = args.includes('--download')
  const fixtureGiven = flagGiven(args, 'fixture')
  const fixture = requiredFlagValue(args, 'fixture', 'longmemeval-s-subset')
  const datasetGiven = flagGiven(args, 'dataset')
  const dataset = requiredFlagValue(args, 'dataset', 's')
  const sample = parseFlagPath(args, 'sample')
  const retriever = requiredFlagValue(args, 'retriever', 'bm25')
  const protocol = requiredFlagValue(args, 'protocol', 'answer-ids')
  const topKRaw = requiredFlagValue(args, 'top-k', '25')
  const out = parseFlagPath(args, 'out')
  if (download && fixtureGiven) {
    throw new ContentFreeError('--fixture cannot be combined with --download')
  }
  if (!EXPORT_DATASETS.includes(dataset)) {
    throw new ContentFreeError(
      `unknown --dataset '${dataset}': expected ${EXPORT_DATASETS.join(' or ')}`,
    )
  }
  if (datasetGiven && !download) {
    throw new ContentFreeError('--dataset needs --download')
  }
  if (sample !== undefined && !download) {
    throw new ContentFreeError('--sample needs --download')
  }
  const topK = Number(topKRaw)
  if (!Number.isInteger(topK) || topK <= 0) {
    throw new ContentFreeError('--top-k must be a positive integer')
  }
  const safeOut = assertSafeExportPath(out)
  return { download, fixture, dataset, sample, retriever, protocol, topK, safeOut }
}

async function loadQuestions({ download, fixture, dataset, sample }) {
  if (!download) return normalizeQuestions(loadFixtureJson(fixture))
  const { path, sha256 } = await ensureDataset({ variant: dataset })
  let questions = normalizeQuestions([...readJsonArray(path)])
  if (sample !== undefined) {
    try {
      questions = applySample(questions, loadSampleFile(sample), sha256)
    } catch {
      throw new ContentFreeError(`--sample ${sample}: failed validation against dataset`)
    }
  }
  return questions
}

async function main() {
  try {
    const opts = parseCliArgs(process.argv.slice(2))
    validateExportOptions(opts.retriever, opts.protocol, opts.topK)
    const retrieverInstance = await resolveExportRetriever(opts.retriever)
    const questions = await loadQuestions(opts)
    const { rows, summary } = await exportRerankRowsAsync(questions, {
      ...opts,
      retrieverInstance,
    })
    mkdirSync(dirname(opts.safeOut), { recursive: true })
    const body = rows.length > 0 ? `${rows.map((r) => JSON.stringify(r)).join('\n')}\n` : ''
    writeFileSync(opts.safeOut, body, 'utf8')
    process.stdout.write(`${JSON.stringify(summary)}\n`)
  } catch (err) {
    const message =
      err instanceof ContentFreeError
        ? err.message
        : `rerank-export failed (${err instanceof Error ? err.name : 'Error'})`
    process.stderr.write(`${message}\n`)
    process.exit(2)
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main()
