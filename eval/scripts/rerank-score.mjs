// SPDX-License-Identifier: Apache-2.0
// Offline rerank comparison scorer for LongMemEval spikes (#609).
//
// ADVISORY ONLY: deterministic, zero new deps. Compares baseline
// (`candidate_session_ids` order from `rerank-export.mjs`) against reranked
// output (`ranked_session_ids` or parallel `scores`) using the exact same
// retrieval metrics as `longmemeval.mjs` (`lib.mjs` + `retrieval-metrics.mjs`).
//
// Content-free output and errors only (hard rule 6): never prints query or
// candidate text, and parses JSONL with ContentFreeError on syntax failures.
//
// Usage:
//   node eval/scripts/rerank-score.mjs --export <export.jsonl> \
//     --reranked <reranked.jsonl> [--k 5] [--protocol answer-ids|upstream|paper] [--json]
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { ContentFreeError } from '../src/content-free-error.mjs'
import { ABILITIES, isAbstention, parseFlag, parsePathFlag, scoreRanked } from '../src/lib.mjs'
import { PROTOCOLS, upstreamMetrics } from '../src/retrieval-metrics.mjs'

const newTally = () => ({ n: 0, hits: 0, rr: 0, sums: {} })
const rate = (sum, n) => +(sum / (n || 1)).toFixed(4)
const roundDelta = (after, before) => {
  const diff = +(after - before).toFixed(4)
  return Object.is(diff, -0) ? 0 : diff
}

function tally(into, { hit, rr, extra }) {
  into.n++
  if (hit) into.hits++
  into.rr += rr
  for (const [key, value] of Object.entries(extra)) into.sums[key] = (into.sums[key] ?? 0) + value
}

function rates({ n, hits, rr, sums }, k) {
  return {
    [`session_recall_at_${k}`]: rate(hits, n),
    session_mrr: rate(rr, n),
    ...Object.fromEntries(Object.entries(sums).map(([key, sum]) => [key, rate(sum, n)])),
  }
}

function abilityRows(perAbility, k) {
  const order = [...ABILITIES, ...Object.keys(perAbility).filter((a) => !ABILITIES.includes(a))]
  return Object.fromEntries(
    order
      .filter((ability) => perAbility[ability])
      .map((ability) => [ability, { n: perAbility[ability].n, ...rates(perAbility[ability], k) }]),
  )
}

function diffMetrics(before, after) {
  return Object.fromEntries(
    Object.keys(before).map((key) => [key, roundDelta(after[key], before[key])]),
  )
}

function diffAbilities(before, after) {
  return Object.fromEntries(
    Object.keys(before).map((ability) => {
      const { n, ...baseRates } = before[ability]
      const { n: _afterN, ...rerankedRates } = after[ability]
      return [ability, { n, ...diffMetrics(baseRates, rerankedRates) }]
    }),
  )
}

/**
 * Build the corpus ID list for ideal DCG: every gold session is included even
 * if first-stage top-k missed it, preventing NDCG inflation when recall < 1.
 */
function corpusForScoring(candidateIds, goldIds) {
  const candCounts = new Map()
  for (const id of candidateIds) candCounts.set(id, (candCounts.get(id) ?? 0) + 1)
  const seenGold = new Map()
  const missingGold = []
  for (const id of goldIds) {
    const needed = (seenGold.get(id) ?? 0) + 1
    seenGold.set(id, needed)
    if (needed > (candCounts.get(id) ?? 0)) missingGold.push(id)
  }
  return [...candidateIds, ...missingGold]
}

/** Assert `ranked` is a multiset permutation of `candidates` (no dropped, duplicated, or invented IDs). */
function assertCandidatePermutation(qid, ranked, candidates) {
  if (ranked.length !== candidates.length) {
    throw new ContentFreeError(
      `${qid}: ranked_session_ids length (${ranked.length}) does not match candidate_session_ids (${candidates.length})`,
    )
  }
  const counts = new Map()
  for (const id of candidates) counts.set(id, (counts.get(id) ?? 0) + 1)
  for (const id of ranked) {
    if (typeof id !== 'string') {
      throw new ContentFreeError(`${qid}: ranked_session_ids must contain only strings`)
    }
    const remaining = counts.get(id) ?? 0
    if (remaining === 0) {
      throw new ContentFreeError(
        `${qid}: ranked_session_ids is not a permutation of candidate_session_ids`,
      )
    }
    counts.set(id, remaining - 1)
  }
}

/** Resolve one question's reranked session order from `ranked_session_ids` or parallel `scores`. */
export function resolveRerankedIds(exportRow, rerankRow) {
  const qid = exportRow.question_id
  const candidates = exportRow.candidate_session_ids
  if (Array.isArray(rerankRow.ranked_session_ids)) {
    assertCandidatePermutation(qid, rerankRow.ranked_session_ids, candidates)
    return rerankRow.ranked_session_ids
  }
  if (Array.isArray(rerankRow.scores)) {
    if (rerankRow.scores.length !== candidates.length) {
      throw new ContentFreeError(
        `${qid}: scores length (${rerankRow.scores.length}) does not match candidate_session_ids (${candidates.length})`,
      )
    }
    if (!rerankRow.scores.every((s) => typeof s === 'number' && Number.isFinite(s))) {
      throw new ContentFreeError(`${qid}: scores must contain only finite numbers`)
    }
    return candidates
      .map((_, i) => i)
      .sort((a, b) => rerankRow.scores[b] - rerankRow.scores[a] || a - b)
      .map((i) => candidates[i])
  }
  throw new ContentFreeError(`${qid}: reranked row must include ranked_session_ids or scores`)
}

/** Parse a JSONL file without ever quoting file text in error messages (hard rule 6). */
export function readJsonlContentFree(filePath, label) {
  if (!existsSync(filePath)) throw new ContentFreeError(`${label} file not found`)
  const raw = readFileSync(filePath, 'utf8')
  const rows = []
  const lines = raw.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (line === '') continue
    try {
      const parsed = JSON.parse(line)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new ContentFreeError(`${label}: line ${i + 1} must be a JSON object`)
      }
      rows.push(parsed)
    } catch (err) {
      if (err instanceof ContentFreeError) throw err
      throw new ContentFreeError(`${label}: line ${i + 1} is not valid JSON`)
    }
  }
  return rows
}

function indexRerankRows(rerankRows) {
  const byId = new Map()
  for (const row of rerankRows) {
    if (typeof row.question_id !== 'string' || row.question_id.length === 0) {
      throw new ContentFreeError('reranked row is missing question_id')
    }
    if (byId.has(row.question_id)) {
      throw new ContentFreeError(`duplicate reranked entry for ${row.question_id}`)
    }
    byId.set(row.question_id, row)
  }
  return byId
}

function validateExportRow(row) {
  if (typeof row.question_id !== 'string' || row.question_id.length === 0) {
    throw new ContentFreeError('export row is missing question_id')
  }
  if (!Array.isArray(row.gold_session_ids) || !Array.isArray(row.candidate_session_ids)) {
    throw new ContentFreeError(
      `${row.question_id}: missing gold_session_ids or candidate_session_ids`,
    )
  }
}

function scoreOrder(rankedIds, goldIds, corpusIds, k) {
  const ranked = rankedIds.map((session_id) => ({ session_id }))
  const { hit, rr } = scoreRanked(ranked, goldIds, k)
  return { hit, rr, extra: upstreamMetrics(rankedIds, goldIds, corpusIds) }
}

function accumulateRow(state, row, rerankRow, k) {
  const baselineIds = row.candidate_session_ids
  const rerankedIds = resolveRerankedIds(row, rerankRow)
  const corpusIds = corpusForScoring(baselineIds, row.gold_session_ids)
  const baseScore = scoreOrder(baselineIds, row.gold_session_ids, corpusIds, k)
  const rerankScore = scoreOrder(rerankedIds, row.gold_session_ids, corpusIds, k)
  tally(state.baseTotal, baseScore)
  tally(state.rerankTotal, rerankScore)
  const ability = typeof row.ability === 'string' && row.ability ? row.ability : 'unknown'
  state.baseByAbility[ability] ??= newTally()
  state.rerankByAbility[ability] ??= newTally()
  tally(state.baseByAbility[ability], baseScore)
  tally(state.rerankByAbility[ability], rerankScore)
}

function buildComparisonReport(
  state,
  { k, protocol, totalQuestions, abstentionSkipped, noTargetSkipped },
) {
  const baselineMetrics = rates(state.baseTotal, k)
  const rerankedMetrics = rates(state.rerankTotal, k)
  const baselineAbilities = abilityRows(state.baseByAbility, k)
  const rerankedAbilities = abilityRows(state.rerankByAbility, k)
  return {
    harness: 'longmemeval-rerank-score',
    tier: 'advisory',
    k,
    protocol,
    questions: totalQuestions,
    scored: state.baseTotal.n,
    abstention_skipped: abstentionSkipped,
    ...(protocol === 'upstream' ? { no_target_skipped: noTargetSkipped } : {}),
    baseline: { metrics: baselineMetrics, by_ability: baselineAbilities },
    reranked: { metrics: rerankedMetrics, by_ability: rerankedAbilities },
    delta: {
      metrics: diffMetrics(baselineMetrics, rerankedMetrics),
      by_ability: diffAbilities(baselineAbilities, rerankedAbilities),
    },
  }
}

/** Compute baseline, reranked, and delta LongMemEval retrieval metrics over exported rows. */
export function scoreRerankComparison(
  exportRows,
  rerankRows,
  { k = 5, protocol = 'answer-ids' } = {},
) {
  if (!Number.isInteger(k) || k <= 0) throw new ContentFreeError('--k must be a positive integer')
  const rule = Object.hasOwn(PROTOCOLS, protocol) ? PROTOCOLS[protocol] : undefined
  if (!rule) {
    throw new ContentFreeError(
      `unknown --protocol '${protocol}': expected ${Object.keys(PROTOCOLS).join(' or ')}`,
    )
  }
  const rerankedById = indexRerankRows(rerankRows)
  const seenExportIds = new Set()
  const state = {
    baseTotal: newTally(),
    rerankTotal: newTally(),
    baseByAbility: {},
    rerankByAbility: {},
  }
  let abstentionSkipped = 0
  let noTargetSkipped = 0
  let missingRerank = 0

  for (const row of exportRows) {
    validateExportRow(row)
    if (seenExportIds.has(row.question_id)) {
      throw new ContentFreeError(`duplicate export entry for ${row.question_id}`)
    }
    seenExportIds.add(row.question_id)
    if (!rule.scoresAbstention && isAbstention(row.question_id)) {
      abstentionSkipped++
      continue
    }
    if (protocol === 'upstream' && row.gold_session_ids.length === 0) {
      noTargetSkipped++
      continue
    }
    const rerankRow = rerankedById.get(row.question_id)
    if (!rerankRow) {
      missingRerank++
      continue
    }
    accumulateRow(state, row, rerankRow, k)
  }
  if (missingRerank > 0) {
    throw new ContentFreeError(`missing reranked entries for ${missingRerank} exported question(s)`)
  }
  if (state.baseTotal.n === 0) {
    throw new ContentFreeError(`no scorable questions under --protocol ${protocol}`)
  }
  return buildComparisonReport(state, {
    k,
    protocol,
    totalQuestions: exportRows.length,
    abstentionSkipped,
    noTargetSkipped,
  })
}

function flagGiven(args, name) {
  return args.some((a) => a === `--${name}` || a.startsWith(`--${name}=`))
}

function requiredFlagValue(args, name, fallback) {
  return flagGiven(args, name) ? parseFlag(args, name, '') : fallback
}

function parseFlagPath(args, name) {
  try {
    return parsePathFlag(args, name)
  } catch (err) {
    throw new ContentFreeError(err instanceof Error ? err.message : `--${name} needs a path`)
  }
}

function parseCliArgs(args) {
  const exportPath = parseFlagPath(args, 'export')
  const rerankedPath = parseFlagPath(args, 'reranked')
  if (!exportPath) throw new ContentFreeError('--export is required')
  if (!rerankedPath) throw new ContentFreeError('--reranked is required')
  const k = Number(requiredFlagValue(args, 'k', '5'))
  const protocol = requiredFlagValue(args, 'protocol', 'answer-ids')
  const asJson = args.includes('--json')
  return { exportPath, rerankedPath, k, protocol, asJson }
}

function main() {
  try {
    const { exportPath, rerankedPath, k, protocol, asJson } = parseCliArgs(process.argv.slice(2))
    const exportRows = readJsonlContentFree(exportPath, 'export')
    const rerankRows = readJsonlContentFree(rerankedPath, 'reranked')
    const result = scoreRerankComparison(exportRows, rerankRows, { k, protocol })
    process.stdout.write(`${JSON.stringify(result, null, asJson ? 0 : 2)}\n`)
  } catch (err) {
    const message =
      err instanceof ContentFreeError
        ? err.message
        : `rerank-score failed (${err instanceof Error ? err.name : 'Error'})`
    process.stderr.write(`${message}\n`)
    process.exit(2)
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main()
