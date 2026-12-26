// SPDX-License-Identifier: Apache-2.0
// --judge slice: model-judged answer-synthesis over the golden set.
//
// ADVISORY ONLY: this never gates a PR or the blocking golden-set
// gate (run.mjs + floors.json are untouched). For each question it retrieves
// sessions with the swappable lexical ranker (lib.mjs rankSessions, the
// Phase 1B #77 stand-in), synthesizes an answer from the top-k retrieved
// context, then asks an LLM judge whether the answer matches the gold answer.
//
// Two gateways, one Gateway interface (operation-keyed
// complete(prompt, operation) — mirrors packages/llm):
//   - createFakeJudgeGateway(): deterministic, offline, zero-network. This is
//     the PR-CI / unit-test path. It mirrors the packages/llm FakeGateway
//     contract (no live model, no lockfile/build coupling for the eval pkg).
//   - createGatewayFromEnv(): OpenAI-compatible HTTP gateway pointed at
//     LLM_GATEWAY_URL (self-host "bring your own gateway"), authed
//     with LLM_GATEWAY_API_KEY. Returns null when the secret is absent so the
//     nightly lane SKIPS live calls instead of failing — never a silent
//     network dependency in the default path.

import {
  ContentFreeError,
  normalizeGatewayBaseUrl,
  parseGatewayJson,
} from './content-free-error.mjs'
import { normalizeQuestions, rankSessions, sessionText } from './lib.mjs'

export const SYNTH_OPERATION = 'longmemeval-answer-synthesis'
export const JUDGE_OPERATION = 'longmemeval-answer-judge'

/** Env var carrying the live-model secret. Skip-when-absent gates on this. */
export const GATEWAY_API_KEY_ENV = 'LLM_GATEWAY_API_KEY'

/** Env var configuring per-question / per-request judge timeout in milliseconds. */
export const JUDGE_TIMEOUT_ENV = 'LLM_JUDGE_TIMEOUT_MS'
export const DEFAULT_JUDGE_TIMEOUT_MS = 30_000

/** Parse a positive integer timeout in milliseconds, falling back to DEFAULT_JUDGE_TIMEOUT_MS. */
export function parseJudgeTimeoutMs(raw) {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : DEFAULT_JUDGE_TIMEOUT_MS
  }
  if (typeof raw !== 'string') return DEFAULT_JUDGE_TIMEOUT_MS
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return DEFAULT_JUDGE_TIMEOUT_MS
  const parsed = Number(trimmed)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_JUDGE_TIMEOUT_MS
}

/** Build the answer-synthesis prompt from the top-k retrieved sessions. */
export function buildSynthesisPrompt(question, sessions) {
  const context = sessions.map((s, i) => `[session ${i + 1}]\n${sessionText(s)}`).join('\n\n')
  return [
    'You are answering a question using only the retrieved conversation context.',
    "If the context does not contain the answer, reply exactly: I don't know.",
    '',
    `Question: ${question}`,
    '',
    'Context:',
    context,
    '',
    'Answer concisely:',
  ].join('\n')
}

/** Build the judge prompt comparing a synthesized answer to the gold answer. */
export function buildJudgePrompt(question, gold, candidate) {
  return [
    'You are grading whether a candidate answer is correct.',
    'Reply with exactly "yes" if the candidate matches the reference answer in',
    'meaning, otherwise reply exactly "no".',
    '',
    `Question: ${question}`,
    `Reference answer: ${gold}`,
    `Candidate answer: ${candidate}`,
    '',
    'Correct (yes/no):',
  ].join('\n')
}

/** Parse a judge completion into a boolean verdict. */
export function parseVerdict(completion) {
  return /^\s*yes\b/i.test(completion ?? '')
}

/**
 * Deterministic offline judge gateway. Mirrors the packages/llm FakeGateway
 * Gateway interface (embed/complete keyed by operation). Synthesis echoes the
 * gold answer carried inline; the judge does a normalized substring match. No
 * network, no model — semantic quality is the live nightly lane's job.
 *
 * `golds` maps question text -> gold answer so the fake can synthesize a
 * plausible-but-deterministic answer without a real model.
 */
export function createFakeJudgeGateway(golds = new Map()) {
  const calls = { embed: [], complete: [] }
  const norm = (s) =>
    (s ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9 ]/g, '')
      .trim()
  return {
    calls,
    embed(texts, operation) {
      calls.embed.push({ texts, operation })
      return Promise.resolve(texts.map(() => []))
    },
    complete(prompt, operation) {
      calls.complete.push({ prompt, operation })
      if (operation === SYNTH_OPERATION) {
        for (const [question, gold] of golds) {
          if (prompt.includes(question)) return Promise.resolve(gold)
        }
        return Promise.resolve("I don't know.")
      }
      // Judge: extract reference + candidate lines, normalized substring match.
      const ref = norm(/Reference answer: (.*)/.exec(prompt)?.[1])
      const cand = norm(/Candidate answer: (.*)/.exec(prompt)?.[1])
      const match = ref.length > 0 && (cand.includes(ref) || ref.includes(cand))
      return Promise.resolve(match ? 'yes' : 'no')
    },
  }
}

/**
 * OpenAI-compatible HTTP gateway. Returns null when the secret env
 * var is absent — the caller treats null as "skip the live lane".
 */
export function createGatewayFromEnv(env = process.env) {
  const apiKey = env[GATEWAY_API_KEY_ENV]
  if (!apiKey) return null
  // Treat '' as unset for optional CI secrets/variables (#122).
  const baseUrl = normalizeGatewayBaseUrl(env.LLM_GATEWAY_URL)
  const model = env.LLM_JUDGE_MODEL || 'gpt-4o-mini'
  const timeoutMs = parseJudgeTimeoutMs(env[JUDGE_TIMEOUT_ENV])
  let firstServedModel = null
  let servedModelVaried = false
  return {
    servedModel() {
      return firstServedModel
    },
    servedModelVaried() {
      return servedModelVaried
    },
    embed() {
      return Promise.reject(new Error('embed not used by --judge'))
    },
    async complete(prompt, _operation, options = {}) {
      let res
      const timeoutSignal = AbortSignal.timeout(timeoutMs)
      const signal = options?.signal
        ? AbortSignal.any([options.signal, timeoutSignal])
        : timeoutSignal
      try {
        res = await fetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }] }),
          signal,
        })
      } catch (err) {
        if (err instanceof ContentFreeError) throw err
        const name = err instanceof Error ? err.name : 'Error'
        throw new ContentFreeError(`gateway error: ${name}`)
      }
      const data = await parseGatewayJson(res)
      if (typeof data.model === 'string' && data.model.length > 0) {
        if (firstServedModel === null) firstServedModel = data.model
        else if (data.model !== firstServedModel) servedModelVaried = true
      }
      const content = data.choices?.[0]?.message?.content
      return typeof content === 'string' ? content : ''
    },
  }
}

function isNormalizedQuestions(dataset) {
  return (
    Array.isArray(dataset) &&
    dataset.every(
      (q) =>
        Array.isArray(q?.haystack_sessions) &&
        q.haystack_sessions.every((s) => !Array.isArray(s) && Array.isArray(s?.turns)),
    )
  )
}

/** Content-free error label (status code or error class only; never prompt/answer text). */
export function formatJudgeError(err) {
  if (err instanceof ContentFreeError) return err.message
  const name = err instanceof Error && err.name ? err.name : 'Error'
  const status =
    err && typeof err === 'object' && Number.isInteger(err.status) ? ` HTTP ${err.status}` : ''
  return `gateway error: ${name}${status}`
}

function runWithQuestionTimeout(fn, timeoutMs) {
  const controller = new AbortController()
  let timer
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (cb, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      cb(value)
    }
    timer = setTimeout(() => {
      const err = new ContentFreeError('gateway error: TimeoutError')
      controller.abort(err)
      finish(reject, err)
    }, timeoutMs)
    timer.unref?.()
    Promise.resolve()
      .then(() => fn(controller.signal))
      .then(
        (value) => finish(resolve, value),
        (err) => finish(reject, err),
      )
  })
}

async function judgeOneQuestion(q, gateway, k, signal) {
  const ranked = rankSessions(q.question, q.haystack_sessions)
  const topIds = new Set(ranked.slice(0, k).map((r) => r.session_id))
  const retrieved = q.haystack_sessions.filter((s) => topIds.has(s.session_id))
  const synthesized = await gateway.complete(
    buildSynthesisPrompt(q.question, retrieved),
    SYNTH_OPERATION,
    { signal },
  )
  const verdict = await gateway.complete(
    buildJudgePrompt(q.question, q.answer, synthesized),
    JUDGE_OPERATION,
    { signal },
  )
  return parseVerdict(verdict)
}

const defaultLogError = (line) => {
  process.stderr.write(`${line}\n`)
}

function buildJudgeReport({ fixture, k, gateway, total, correct, gatewayErrorCount, perType }) {
  const nAnswered = total - gatewayErrorCount
  const servedModel = gateway.servedModel?.() ?? null
  return {
    harness: 'longmemeval-judge',
    tier: 'advisory',
    fixture,
    k,
    ...(servedModel
      ? { served_model: servedModel, served_model_varied: gateway.servedModelVaried?.() ?? false }
      : {}),
    questions: total,
    n_answered: nAnswered,
    gateway_error_count: gatewayErrorCount,
    metrics: { answer_accuracy: nAnswered > 0 ? +(correct / nAnswered).toFixed(4) : null },
    by_question_type: Object.fromEntries(
      Object.entries(perType).map(([t, v]) => [t, +(v.correct / v.n).toFixed(4)]),
    ),
  }
}

/**
 * Run the model-judged answer-synthesis slice over a dataset with an injected
 * gateway. Isolates per-question timeouts and gateway errors so a single
 * failure does not crash the run; reports `n_answered` and `gateway_error_count`.
 */
export async function runJudge(
  dataset,
  gateway,
  { k = 5, fixture = 'unknown', timeoutMs, logError = defaultLogError } = {},
) {
  const questions = isNormalizedQuestions(dataset) ? dataset : normalizeQuestions(dataset)
  const resolvedTimeoutMs =
    timeoutMs === undefined
      ? parseJudgeTimeoutMs(process.env[JUDGE_TIMEOUT_ENV])
      : parseJudgeTimeoutMs(timeoutMs)
  let correct = 0
  let gatewayErrorCount = 0
  const perType = {}
  for (const q of questions) {
    let isCorrect
    try {
      isCorrect = await runWithQuestionTimeout(
        (signal) => judgeOneQuestion(q, gateway, k, signal),
        resolvedTimeoutMs,
      )
    } catch (err) {
      gatewayErrorCount++
      const qid = typeof q.question_id === 'string' && q.question_id ? q.question_id : 'unknown'
      logError(`judge question ${qid} failed: ${formatJudgeError(err)}`)
      continue
    }
    if (isCorrect) correct++
    perType[q.question_type] ??= { n: 0, correct: 0 }
    perType[q.question_type].n++
    if (isCorrect) perType[q.question_type].correct++
  }
  return buildJudgeReport({
    fixture,
    k,
    gateway,
    total: questions.length,
    correct,
    gatewayErrorCount,
    perType,
  })
}
