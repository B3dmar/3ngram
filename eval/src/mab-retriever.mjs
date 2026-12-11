// SPDX-License-Identifier: Apache-2.0
// MemoryAgentBench (MAB) retriever selection and recency-aware lexical ranker.
//
// ADVISORY ONLY: keeps MAB's recency-tie-broken lexical stand-in (plus its
// WeakMap-cached inverted index for large official Parquet haystacks) behind
// the same pluggable retriever seam (`lexical` | `bm25` | `real`) used by
// LongMemEval (retriever.mjs).

import { ContentFreeError, safeErrorField } from './content-free-error.mjs'
import { parseFlag, rankSessions, sessionText, tokenize } from './lib.mjs'
import { KNOWN_RETRIEVERS, resolveRetriever, resolveRetrieverName } from './retriever.mjs'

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
 * MAB lexical stand-in: rank sessions by token-overlap (lib.rankSessions),
 * then break ties by RECENCY — newest `session_date` first. For large shared
 * haystacks (official MAB parquets up to 18k sessions/row), a WeakMap-cached
 * inverted index yields the exact same top session in O(postings).
 */
export function lexicalRank(question, sessions) {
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

export const mabLexicalRetriever = {
  name: 'lexical',
  async rankSessions(question, sessions) {
    return lexicalRank(question, sessions)
  },
}

/** Validate retriever name and throw a ContentFreeError if unknown (hard rule 6). */
export function assertValidRetriever(name) {
  if (!KNOWN_RETRIEVERS.includes(name)) {
    const safeName = name === '' ? 'empty' : (safeErrorField(name) ?? 'invalid')
    throw new ContentFreeError(
      `unknown retriever: ${safeName} (expected one of: ${KNOWN_RETRIEVERS.join(', ')})`,
    )
  }
}

/** Parse `--retriever <name>` / `--retriever=<name>`, returning '' when bare. */
export function parseRetrieverFlag(argv) {
  const given = argv.some((a) => a === '--retriever' || a.startsWith('--retriever='))
  return given ? parseFlag(argv, 'retriever', '') : undefined
}

/**
 * Resolve a MAB retriever by name (`lexical`, `bm25`, or `real`), accepting an
 * optional `deps.resolveRetriever` factory for offline unit testing without a DB.
 */
export async function resolveMabRetriever(name, env = process.env, deps = {}) {
  assertValidRetriever(name)
  if (typeof deps.resolveRetriever === 'function') {
    return deps.resolveRetriever(name, env)
  }
  if (name === 'lexical') return { retriever: mabLexicalRetriever, skipReason: null }
  return resolveRetriever(name, env)
}

/** Resolve from CLI flag / EVAL_RETRIEVER env, honoring legacy `deps.rank`. */
export async function resolveEvalRetriever(retrieverOption, env, deps) {
  const retrieverName = resolveRetrieverName(retrieverOption, env)
  assertValidRetriever(retrieverName)
  if (typeof deps.rank === 'function') {
    return {
      retrieverName,
      retriever: {
        name: retrieverName,
        async rankSessions(question, sessions) {
          return deps.rank(question, sessions)
        },
      },
      skipReason: null,
    }
  }
  const resolved = await resolveMabRetriever(retrieverName, env, deps)
  return { retrieverName, retriever: resolved.retriever, skipReason: resolved.skipReason }
}

/** Deduplicate shared haystack arrays across row questions before cache prefill. */
export function prepareItemsFor(instances) {
  const seenHaystacks = new Set()
  return instances.map((inst) => {
    const sessions = inst.haystack_sessions ?? []
    if (seenHaystacks.has(sessions)) return { question: inst.question, haystack_sessions: [] }
    seenHaystacks.add(sessions)
    return { question: inst.question, haystack_sessions: sessions }
  })
}
