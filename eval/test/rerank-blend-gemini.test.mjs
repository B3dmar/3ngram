// SPDX-License-Identifier: Apache-2.0
// Offline unit and CLI tests for Track B1 (#615, refs #609):
//   1. rerank-export.mjs: candidate_scores + --retriever real + EVAL_EMBED_CACHE hooks
//   2. rerank-score.mjs: --blend-alphas min-max score blending + edge cases
//   3. tool-selection-model.mjs: max_completion_tokens default 1024 + env override
//   4. longmemeval.mjs: --download [--sample ...] --judge composition
//   5. judge.mjs: LLM_JUDGE_TIMEOUT_MS per-question timeout + error isolation
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  exportRerankRows,
  exportRerankRowsAsync,
  resolveExportRetriever,
} from '../scripts/rerank-export.mjs'
import {
  blendScores,
  minMaxNormalize,
  parseBlendAlphas,
  scoreRerankComparison,
} from '../scripts/rerank-score.mjs'
import { ContentFreeError } from '../src/content-free-error.mjs'
import { CACHE_DIR, LONGMEMEVAL_ORACLE } from '../src/download.mjs'
import {
  createGatewayFromEnv as createJudgeGateway,
  DEFAULT_JUDGE_TIMEOUT_MS,
  GATEWAY_API_KEY_ENV,
  JUDGE_TIMEOUT_ENV,
  parseJudgeTimeoutMs,
  runJudge,
} from '../src/judge.mjs'
import {
  createGatewayFromEnv as createSelectionGateway,
  DEFAULT_MAX_COMPLETION_TOKENS,
  MAX_TOKENS_ENV,
  parseMaxCompletionTokens,
} from '../src/tool-selection-model.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const exportScript = join(here, '../scripts/rerank-export.mjs')
const scoreScript = join(here, '../scripts/rerank-score.mjs')
const lmeCli = join(here, '../src/longmemeval.mjs')
const CANARY = 'SENSITIVE_CANARY_B1_615_DO_NOT_LEAK'

async function withLoopbackServer(handler, fn) {
  const server = createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    return await fn(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

function makeSampleQuestions() {
  return [
    {
      question_id: 'q_abs',
      question_type: 'single-session-user',
      question: 'Never happened?',
      answer_session_ids: [],
      haystack_sessions: [{ session_id: 's0', turns: [{ role: 'user', content: 'noise' }] }],
    },
    {
      question_id: 'q1',
      question_type: 'knowledge-update',
      question: 'Which database did we pick?',
      answer_session_ids: ['s_pg'],
      haystack_sessions: [
        {
          session_id: 's_pg',
          turns: [{ role: 'user', content: 'We picked database PostgreSQL.' }],
        },
        { session_id: 's_other', turns: [{ role: 'user', content: 'Unrelated coffee chat.' }] },
      ],
    },
  ]
}

test('rerank-export emits finite candidate_scores aligned 1:1 for lexical, bm25, and real retrievers', async () => {
  const questions = makeSampleQuestions()
  for (const retriever of ['lexical', 'bm25']) {
    const { rows } = exportRerankRows(questions, { retriever, protocol: 'answer-ids', topK: 5 })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].candidate_scores.length, rows[0].candidates.length)
    assert.equal(rows[0].candidate_scores.length, rows[0].candidate_session_ids.length)
    assert.ok(rows[0].candidate_scores.every((s) => typeof s === 'number' && Number.isFinite(s)))
    assert.ok(rows[0].candidate_scores[0] >= rows[0].candidate_scores[1])
  }

  let preparedIds = []
  let finished = false
  const fakeReal = {
    name: 'real',
    async prepare(selected) {
      preparedIds = selected.map((q) => q.question_id)
    },
    async rankSessions(_question, sessions) {
      return sessions
        .map((s) => ({ session_id: s.session_id, score: s.session_id === 's_pg' ? 0.92 : 0.15 }))
        .sort((a, b) => b.score - a.score)
    },
    finish() {
      finished = true
    },
    stats() {
      return { hits: 3, misses: 0 }
    },
  }
  const { rows, summary } = await exportRerankRowsAsync(questions, {
    retriever: 'real',
    protocol: 'answer-ids',
    topK: 2,
    retrieverInstance: fakeReal,
  })
  assert.deepEqual(preparedIds, ['q1'])
  assert.equal(finished, true)
  assert.equal(summary.retriever, 'real')
  assert.deepEqual(summary.embedding_cache, { hits: 3, misses: 0 })
  assert.deepEqual(rows[0].candidate_session_ids, ['s_pg', 's_other'])
  assert.deepEqual(rows[0].candidate_scores, [0.92, 0.15])
})

test('rerank-export --retriever real fails cleanly with content-free diagnostics when env is missing', async () => {
  await assert.rejects(
    () => resolveExportRetriever('real', { env: {} }),
    (err) => err instanceof ContentFreeError && /DATABASE_URL/.test(err.message),
  )
  await assert.rejects(
    () => resolveExportRetriever('real', { env: { DATABASE_URL: 'postgres://localhost/test' } }),
    (err) => err instanceof ContentFreeError && /LLM_GATEWAY_API_KEY/.test(err.message),
  )
  const dir = mkdtempSync(join(tmpdir(), '3ngram-real-skip-'))
  try {
    const outPath = join(dir, 'pairs.jsonl')
    const res = spawnSync(
      'node',
      [exportScript, '--fixture', 'longmemeval-s-subset', '--retriever', 'real', '--out', outPath],
      { encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } },
    )
    assert.equal(res.status, 2)
    assert.equal(res.stdout, '')
    assert.match(res.stderr, /--retriever=real skipped: DATABASE_URL not set/)
    assert.equal(existsSync(outPath), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('rerank-export rejects non-finite scores and calls finish() even when ranking throws', async () => {
  let finished = false
  const badRetriever = {
    name: 'real',
    async rankSessions() {
      return [{ session_id: 's_pg', score: Number.NaN }]
    },
    finish() {
      finished = true
    },
  }
  await assert.rejects(
    () =>
      exportRerankRowsAsync(makeSampleQuestions(), {
        retriever: 'real',
        retrieverInstance: badRetriever,
      }),
    ContentFreeError,
  )
  assert.equal(finished, true)
})

test('minMaxNormalize, blendScores, and parseBlendAlphas handle constant arrays and validation', () => {
  assert.deepEqual(minMaxNormalize([]), [])
  assert.deepEqual(minMaxNormalize([7]), [0])
  assert.deepEqual(minMaxNormalize([4, 4, 4]), [0, 0, 0])
  assert.deepEqual(minMaxNormalize([-2, 0, 2]), [0, 0.5, 1])

  const blendedConst = blendScores([5, 5, 5], [1, 3, 2], 0.5)
  assert.ok(blendedConst.every((v) => Number.isFinite(v)))
  assert.deepEqual(blendedConst, [0, 0.5, 0.25])

  assert.deepEqual(parseBlendAlphas('0, 0.2, 0.5, 0.50, 1.0'), [0, 0.2, 0.5, 1])
  for (const bad of ['', '   ', '0,,1', '-0.1', '1.1', 'NaN', 'abc', '0.5,']) {
    assert.throws(() => parseBlendAlphas(bad), ContentFreeError, `expected reject for "${bad}"`)
  }
})

test('rerank-score --blend-alphas sweeps alphas and reports per-ability metrics alongside baseline/reranked', () => {
  // q_ku: first-stage keeps both gold sessions in top-2; pure reranker demotes g2 behind d1/d2.
  // q_ms: pure reranker promotes g3 from rank 3 to rank 1; alpha=0.4 preserves both wins.
  const exportRows = [
    {
      question_id: 'q_ku',
      ability: 'knowledge-update',
      gold_session_ids: ['g1', 'g2'],
      candidate_session_ids: ['g1', 'g2', 'd1', 'd2'],
      candidate_scores: [10, 9, 2, 1],
    },
    {
      question_id: 'q_ms',
      ability: 'multi-session-reasoning',
      gold_session_ids: ['g3'],
      candidate_session_ids: ['d3', 'd4', 'g3'],
      candidate_scores: [10, 8, 1],
    },
  ]
  const rerankRows = [
    { question_id: 'q_ku', scores: [10, 1, 5, 4] },
    { question_id: 'q_ms', scores: [1, 2, 10] },
  ]
  const report = scoreRerankComparison(exportRows, rerankRows, {
    k: 2,
    protocol: 'answer-ids',
    blendAlphas: [0, 0.4, 1],
  })
  assert.equal(report.blends.length, 3)
  const [b0, b04, b1] = report.blends
  assert.deepEqual(b0.metrics, report.reranked.metrics)
  assert.deepEqual(b0.by_ability, report.reranked.by_ability)
  assert.deepEqual(b1.metrics, report.baseline.metrics)
  assert.deepEqual(b1.by_ability, report.baseline.by_ability)
  assert.equal(b1.delta.metrics.session_mrr, 0)
  assert.equal(b04.metrics.session_mrr, 1)
  assert.equal(b04.by_ability['knowledge-update'].session_ndcg_any_at_5, 1)
  assert.equal(b04.by_ability['multi-session-reasoning'].session_mrr, 1)

  const dir = mkdtempSync(join(tmpdir(), '3ngram-blend-cli-'))
  try {
    const expPath = join(dir, 'exp.jsonl')
    const rerPath = join(dir, 'rer.jsonl')
    writeFileSync(expPath, `${exportRows.map((r) => JSON.stringify(r)).join('\n')}\n`)
    writeFileSync(rerPath, `${rerankRows.map((r) => JSON.stringify(r)).join('\n')}\n`)
    const stdout = execFileSync(
      'node',
      [
        scoreScript,
        '--export',
        expPath,
        '--reranked',
        rerPath,
        '--k',
        '2',
        '--blend-alphas',
        '0,0.4,1',
        '--json',
      ],
      { encoding: 'utf8' },
    )
    const parsed = JSON.parse(stdout)
    assert.deepEqual(
      parsed.blends.map((b) => b.alpha),
      [0, 0.4, 1],
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('rerank-score blending fails closed when candidate_scores or rerank scores are missing', () => {
  const rowNoCandScores = {
    question_id: 'q1',
    ability: 'knowledge-update',
    gold_session_ids: ['g1'],
    candidate_session_ids: ['g1', 'd1'],
  }
  assert.throws(
    () =>
      scoreRerankComparison([rowNoCandScores], [{ question_id: 'q1', scores: [1, 0] }], {
        blendAlphas: [0.5],
      }),
    ContentFreeError,
  )
  assert.throws(
    () =>
      scoreRerankComparison(
        [{ ...rowNoCandScores, candidate_scores: [2, 1] }],
        [{ question_id: 'q1', ranked_session_ids: ['g1', 'd1'] }],
        { blendAlphas: [0.5] },
      ),
    ContentFreeError,
  )
})

test('tool-selection-model defaults max_completion_tokens to 1024 and validates env override', async () => {
  assert.equal(DEFAULT_MAX_COMPLETION_TOKENS, 1024)
  for (const bad of [undefined, '', '0', '-10', '12.5', '1024px', 'abc']) {
    assert.equal(parseMaxCompletionTokens(bad), 1024)
  }
  assert.equal(parseMaxCompletionTokens(' 2048 '), 2048)
  assert.equal(parseMaxCompletionTokens(512), 512)

  const seenTokens = []
  await withLoopbackServer(
    async (req, res) => {
      const body = JSON.parse(await readBody(req))
      seenTokens.push(body.max_completion_tokens)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({ model: 'fake-model', choices: [{ message: { content: 'remember' } }] }),
      )
    },
    async (origin) => {
      const base = { [GATEWAY_API_KEY_ENV]: 'sk-test', LLM_GATEWAY_URL: origin }
      await createSelectionGateway(base).complete('p1')
      await createSelectionGateway({ ...base, [MAX_TOKENS_ENV]: '2048' }).complete('p2')
      await createSelectionGateway({ ...base, [MAX_TOKENS_ENV]: '-50' }).complete('p3')
    },
  )
  assert.deepEqual(seenTokens, [1024, 2048, 1024])
})

function readOptionalFile(path) {
  try {
    return readFileSync(path)
  } catch (err) {
    if (err?.code === 'ENOENT') return undefined
    throw err
  }
}

test('longmemeval.mjs composes --download [--sample ...] with --judge cleanly', () => {
  const official = JSON.stringify([
    {
      question_id: 'q1',
      question_type: 'single-session-user',
      question: 'What is the mascot?',
      answer: 'quokka',
      haystack_session_ids: ['s1', 's2'],
      haystack_sessions: [
        [{ role: 'user', content: `Mascot is quokka ${CANARY}` }],
        [{ role: 'user', content: 'Noise' }],
      ],
      answer_session_ids: ['s1'],
    },
    {
      question_id: 'q2_abs',
      question_type: 'multi-session',
      question: 'When was the mars trip?',
      answer: "I don't know.",
      haystack_session_ids: ['s1'],
      haystack_sessions: [[{ role: 'user', content: 'No trip mentioned.' }]],
      answer_session_ids: [],
    },
  ])
  const sha256 = createHash('sha256').update(official).digest('hex')
  const cachedOracle = join(CACHE_DIR, LONGMEMEVAL_ORACLE.filename)
  const previous = readOptionalFile(cachedOracle)
  const dir = mkdtempSync(join(tmpdir(), '3ngram-dl-judge-'))
  try {
    mkdirSync(CACHE_DIR, { recursive: true })
    writeFileSync(cachedOracle, official)
    const samplePath = join(dir, 'sample.json')
    writeFileSync(
      samplePath,
      JSON.stringify({ dataset: { name: 'longmemeval_oracle', sha256 }, question_ids: ['q2_abs'] }),
    )
    const env = {
      ...process.env,
      LLM_GATEWAY_API_KEY: '',
      LONGMEMEVAL_ORACLE_SHA256: sha256,
      LONGMEMEVAL_ORACLE_BYTES: String(Buffer.byteLength(official)),
    }
    const fullOut = execFileSync(
      'node',
      [lmeCli, '--download', '--dataset', 'oracle', '--judge', '--json'],
      { encoding: 'utf8', env },
    )
    assert.equal(fullOut.includes(CANARY), false)
    const full = JSON.parse(fullOut)
    assert.equal(full.harness, 'longmemeval-judge')
    assert.equal(full.source, 'download')
    assert.equal(full.fixture, 'longmemeval-oracle-500q')
    assert.equal(full.gateway, 'fake')
    assert.equal(full.questions, 2)
    assert.equal(full.n_answered, 2)
    assert.equal(full.gateway_error_count, 0)
    assert.equal(full.metrics.answer_accuracy, 1)

    const sampledOut = execFileSync(
      'node',
      [lmeCli, '--download', '--dataset', 'oracle', '--sample', samplePath, '--judge', '--json'],
      { encoding: 'utf8', env },
    )
    const sampled = JSON.parse(sampledOut)
    assert.equal(sampled.harness, 'longmemeval-judge')
    assert.equal(sampled.source, 'download')
    assert.equal(sampled.sample, samplePath)
    assert.equal(sampled.questions, 1)
    assert.equal(sampled.n_answered, 1)
    assert.equal(sampled.gateway_error_count, 0)

    const conflict = spawnSync(
      'node',
      [lmeCli, '--download', '--fixture', 'longmemeval-s-subset', '--judge'],
      { encoding: 'utf8', env },
    )
    assert.equal(conflict.status, 2)
    assert.match(conflict.stderr, /--fixture cannot be combined with --download/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(cachedOracle, { force: true })
    if (previous !== undefined) writeFileSync(cachedOracle, previous)
  }
})

function makeQuestion(id, type, question, answer, sid, content) {
  return {
    question_id: id,
    question_type: type,
    question,
    answer,
    answer_session_ids: [sid],
    haystack_sessions: [{ session_id: sid, turns: [{ role: 'user', content }] }],
  }
}

test('judge.mjs isolates per-question timeouts and gateway errors with content-free logs', async () => {
  assert.equal(DEFAULT_JUDGE_TIMEOUT_MS, 30_000)
  for (const bad of [undefined, '0', '-5', 'abc']) assert.equal(parseJudgeTimeoutMs(bad), 30_000)
  assert.equal(parseJudgeTimeoutMs('1500'), 1500)
  const dataset = {
    questions: [
      makeQuestion('q_502', 'single-session-user', `Q1 ${CANARY}`, 'PostgreSQL', 's1', CANARY),
      makeQuestion('q_slow', 'multi-session', 'Q2 slow', 'Berlin', 's2', 'Berlin'),
      makeQuestion('q_ok', 'knowledge-update', 'Q3 ok', 'Rust', 's3', 'Rust'),
    ],
  }
  const logs = []
  await withLoopbackServer(
    async (req, res) => {
      const prompt = JSON.parse(await readBody(req)).messages?.[0]?.content ?? ''
      if (prompt.includes('Q1')) {
        res.writeHead(502, { 'content-type': 'text/plain' })
        res.end(`upstream failed: ${CANARY}`)
        return
      }
      if (prompt.includes('Q2 slow')) {
        // Hold the answer until the client gives up, so this question times out
        // however slow the runner is. The cap only stops a stuck test.
        await new Promise((resolve) => {
          const cap = setTimeout(resolve, 5_000)
          res.on('close', () => {
            clearTimeout(cap)
            resolve()
          })
        })
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ choices: [{ message: { content: 'Berlin' } }] }))
        }
        return
      }
      const content = prompt.includes('Correct (yes/no):') ? 'yes' : 'Rust'
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ model: 'gemini-3-flash', choices: [{ message: { content } }] }))
    },
    async (origin) => {
      const gw = createJudgeGateway({
        [GATEWAY_API_KEY_ENV]: 'sk-test',
        LLM_GATEWAY_URL: origin,
        // 2s, not tens of ms: the first question also pays for the process's
        // first HTTP request, which took over 60ms on a loaded CI runner, and
        // q_ok makes two requests inside one budget.
        [JUDGE_TIMEOUT_ENV]: '2000',
      })
      const result = await runJudge(dataset, gw, {
        k: 5,
        fixture: 'unit',
        timeoutMs: 2_000,
        logError: (line) => logs.push(line),
      })
      assert.equal(result.questions, 3)
      assert.equal(result.n_answered, 1)
      assert.equal(result.gateway_error_count, 2)
      assert.equal(result.metrics.answer_accuracy, 1)
      assert.deepEqual(result.by_question_type, { 'knowledge-update': 1 })
      assert.equal(result.served_model, 'gemini-3-flash')
      assert.equal(logs.length, 2)
      assert.match(logs[0], /q_502.*HTTP 502/)
      assert.match(logs[1], /q_slow.*TimeoutError/)
      assert.ok(logs.every((l) => !l.includes(CANARY)))
      assert.ok(!JSON.stringify(result).includes(CANARY))
    },
  )
  const secretLogs = []
  const failingGw = { complete: () => Promise.reject(new TypeError(`network boom ${CANARY}`)) }
  const allFail = await runJudge({ questions: [dataset.questions[0]] }, failingGw, {
    timeoutMs: 50,
    logError: (line) => secretLogs.push(line),
  })
  assert.equal(allFail.n_answered, 0)
  assert.equal(allFail.gateway_error_count, 1)
  assert.equal(allFail.metrics.answer_accuracy, null)
  assert.deepEqual(allFail.by_question_type, {})
  assert.match(secretLogs[0], /TypeError/)
  assert.equal(secretLogs[0].includes(CANARY), false)
})
