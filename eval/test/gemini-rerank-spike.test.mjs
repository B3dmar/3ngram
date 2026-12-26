// SPDX-License-Identifier: Apache-2.0
// Offline unit and end-to-end tests for spike #609:
//   - Gemini OpenAI-compatible gateway hardening (judge.mjs + tool-selection-model.mjs)
//   - Offline rerank export & comparison scoring scripts (rerank-export.mjs + rerank-score.mjs)
// Zero network, zero external deps: HTTP tests bind a local node:http loopback server.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { assertSafeExportPath, exportRerankRows, REPO_ROOT } from '../scripts/rerank-export.mjs'
import { scoreRerankComparison } from '../scripts/rerank-score.mjs'
import { ContentFreeError } from '../src/content-free-error.mjs'
import {
  createGatewayFromEnv as createJudgeGateway,
  GATEWAY_API_KEY_ENV,
  runJudge,
} from '../src/judge.mjs'
import {
  createGatewayFromEnv as createSelectionGateway,
  runModelToolSelection,
  MODEL_ENV as SELECTION_MODEL_ENV,
} from '../src/tool-selection-model.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const exportScript = join(here, '../scripts/rerank-export.mjs')
const scoreScript = join(here, '../scripts/rerank-score.mjs')
const CANARY = 'SENSITIVE_CANARY_DO_NOT_LEAK_9f2a'

/** Start a local loopback HTTP server for the duration of a test callback. */
async function withLoopbackServer(handler, fn) {
  const server = createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const origin = `http://127.0.0.1:${port}`
  try {
    return await fn(origin)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

/** Read full UTF-8 body of an IncomingMessage. */
async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

test('Gemini OpenAI-compatible URL (with and without trailing slash) preserves served_model', async () => {
  const seen = []
  await withLoopbackServer(
    async (req, res) => {
      const body = JSON.parse(await readBody(req))
      seen.push({ url: req.url, auth: req.headers.authorization, body })
      const prompt = body.messages?.[0]?.content ?? ''
      let content = 'remember'
      if (prompt.includes('Correct (yes/no):')) content = 'yes'
      else if (prompt.includes('Answer concisely:')) content = 'PostgreSQL'
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          id: 'chatcmpl-gemini-1',
          model: 'models/gemini-2.5-flash',
          choices: [{ index: 0, message: { role: 'assistant', content } }],
        }),
      )
    },
    async (origin) => {
      const dataset = {
        questions: [
          {
            question_id: 'q1',
            question_type: 'single-session-user',
            question: 'Which DB?',
            answer: 'PostgreSQL',
            answer_session_ids: ['s1'],
            haystack_sessions: [
              { session_id: 's1', turns: [{ role: 'user', content: 'I picked PostgreSQL.' }] },
            ],
          },
        ],
      }
      const judgeGw = createJudgeGateway({
        [GATEWAY_API_KEY_ENV]: 'sk-gemini-test',
        LLM_GATEWAY_URL: `${origin}/v1beta/openai/`,
        LLM_JUDGE_MODEL: 'gemini-2.5-flash',
      })
      const judgeResult = await runJudge(dataset, judgeGw, { k: 5, fixture: 'unit' })
      assert.equal(judgeResult.served_model, 'models/gemini-2.5-flash')
      assert.equal(judgeResult.served_model_varied, false)
      assert.equal(judgeResult.metrics.answer_accuracy, 1)

      const selGw = createSelectionGateway({
        [GATEWAY_API_KEY_ENV]: 'sk-gemini-test',
        LLM_GATEWAY_URL: `${origin}/v1beta/openai`,
        [SELECTION_MODEL_ENV]: 'gemini-2.5-flash',
      })
      const selResult = await runModelToolSelection({
        scenarios: [{ id: 's1', utterance: 'save this', expected_tool: 'remember' }],
        tools: [
          { name: 'remember', description: 'Persist a memory.' },
          { name: 'search', description: 'Search memories.' },
        ],
        gateway: selGw,
      })
      assert.equal(selResult.served_model, 'models/gemini-2.5-flash')
      assert.equal(selResult.served_model_varied, false)
      assert.equal(selResult.metrics.model_selection_accuracy_at_1, 1)
      assert.equal(selResult.metrics.gateway_error_count, 0)
    },
  )

  assert.equal(seen.length, 3)
  for (const req of seen) {
    assert.equal(req.url, '/v1beta/openai/chat/completions')
    assert.equal(req.auth, 'Bearer sk-gemini-test')
    assert.equal(req.body.model, 'gemini-2.5-flash')
  }
})

test('Google object, Google array, OpenAI, and non-JSON errors never leak error.message canary', async () => {
  const cases = [
    {
      name: 'google-object',
      status: 429,
      body: JSON.stringify({
        error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: `Quota hit: ${CANARY}` },
      }),
      expect: ['HTTP 429', 'status=RESOURCE_EXHAUSTED', 'code=429'],
    },
    {
      name: 'google-array',
      status: 429,
      body: JSON.stringify([
        { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: `Array error: ${CANARY}` } },
      ]),
      expect: ['HTTP 429', 'status=RESOURCE_EXHAUSTED', 'code=429'],
    },
    {
      name: 'openai-object',
      status: 400,
      body: JSON.stringify({
        error: {
          code: 'model_not_found',
          type: 'invalid_request_error',
          param: 'model',
          message: `Bad request: ${CANARY}`,
        },
      }),
      expect: ['HTTP 400', 'code=model_not_found', 'type=invalid_request_error', 'param=model'],
    },
    {
      name: 'plain-text-502',
      status: 502,
      body: `<html>Bad Gateway ${CANARY}</html>`,
      expect: ['HTTP 502'],
    },
    {
      name: 'malformed-200-json',
      status: 200,
      body: `not-json ${CANARY}`,
      expect: ['response is not JSON'],
    },
  ]

  let current = cases[0]
  await withLoopbackServer(
    (_req, res) => {
      res.writeHead(current.status, { 'content-type': 'application/json' })
      res.end(current.body)
    },
    async (origin) => {
      const env = {
        [GATEWAY_API_KEY_ENV]: 'sk-test',
        LLM_GATEWAY_URL: `${origin}/v1beta/openai/`,
      }
      const judgeGw = createJudgeGateway(env)
      const selGw = createSelectionGateway(env)

      for (const tc of cases) {
        current = tc
        await assert.rejects(
          () => judgeGw.complete('prompt'),
          (err) => {
            assert.ok(
              err instanceof ContentFreeError,
              `${tc.name}: judge must throw ContentFreeError`,
            )
            assert.ok(!err.message.includes(CANARY), `${tc.name}: judge leaked canary`)
            for (const token of tc.expect) {
              assert.ok(err.message.includes(token), `${tc.name}: judge missing ${token}`)
            }
            return true
          },
        )
        await assert.rejects(
          () => selGw.complete('prompt'),
          (err) => {
            assert.ok(
              err instanceof ContentFreeError,
              `${tc.name}: selection must throw ContentFreeError`,
            )
            assert.ok(!err.message.includes(CANARY), `${tc.name}: selection leaked canary`)
            for (const token of tc.expect) {
              assert.ok(err.message.includes(token), `${tc.name}: selection missing ${token}`)
            }
            return true
          },
        )
      }

      // Also verify runModelToolSelection JSON output never leaks the canary on gateway errors.
      current = cases[0]
      const out = await runModelToolSelection({
        scenarios: [{ id: 's1', utterance: 'save this', expected_tool: 'remember' }],
        tools: [{ name: 'remember', description: 'Persist a memory.' }],
        gateway: selGw,
      })
      assert.equal(out.metrics.gateway_error_count, 1)
      assert.equal(out.metrics.n_answered, 0)
      assert.ok(!JSON.stringify(out).includes(CANARY))
    },
  )
})

test('rerank-export refuses tracked repo paths and allows eval/.cache/ or external paths', () => {
  assert.throws(
    () => assertSafeExportPath(join(REPO_ROOT, 'eval/fixtures/should-not-write.jsonl')),
    ContentFreeError,
  )
  assert.throws(
    () => assertSafeExportPath(join(REPO_ROOT, 'eval/.cache/../fixtures/escape.jsonl')),
    ContentFreeError,
  )
  assert.throws(
    () => assertSafeExportPath(join(REPO_ROOT, 'eval/.cache-sibling/leak.jsonl')),
    ContentFreeError,
  )
  assert.ok(assertSafeExportPath(join(REPO_ROOT, 'eval/.cache/pairs.jsonl')))
  assert.ok(assertSafeExportPath(join(tmpdir(), 'pairs.jsonl')))

  const forbidden = join(REPO_ROOT, 'eval/fixtures/refused-rerank-609.jsonl')
  const res = spawnSync(
    'node',
    [exportScript, '--fixture', 'longmemeval-s-subset', '--out', forbidden],
    { encoding: 'utf8' },
  )
  assert.equal(res.status, 2)
  assert.match(res.stderr, /--out refused/)
  assert.equal(existsSync(forbidden), false)
})

test('end-to-end rerank-export + rerank-score computes exact baseline, reranked, and delta metrics', () => {
  const dir = mkdtempSync(join(tmpdir(), '3ngram-rerank-609-'))
  try {
    const exportPath = join(dir, 'export.jsonl')
    const exportStdout = execFileSync(
      'node',
      [
        exportScript,
        '--fixture',
        'longmemeval-s-subset',
        '--retriever',
        'bm25',
        '--protocol',
        'answer-ids',
        '--top-k',
        '25',
        '--out',
        exportPath,
      ],
      { encoding: 'utf8' },
    )
    const exportSummary = JSON.parse(exportStdout)
    assert.deepEqual(exportSummary, {
      exported: 5,
      abstention_skipped: 0,
      no_target_skipped: 0,
      retriever: 'bm25',
      protocol: 'answer-ids',
      top_k: 25,
    })
    // Stdout must be strictly content-free (zero fixture text).
    assert.ok(!exportStdout.includes('PostgreSQL'))
    assert.ok(!exportStdout.includes('Tailwind'))

    const exportedRows = readFileSync(exportPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    assert.equal(exportedRows.length, 5)
    for (const row of exportedRows) {
      assert.equal(row.candidates.length, row.candidate_session_ids.length)
      assert.equal(typeof row.query, 'string')
      const expectedIdx = row.candidate_session_ids.findIndex((id) =>
        row.gold_session_ids.includes(id),
      )
      assert.equal(row.gold_index, expectedIdx === -1 ? null : expectedIdx)
    }

    // Synthetic reranker #1 (scores format): rank every gold session highest (score 10), others 1.
    const perfectScoresPath = join(dir, 'reranked-perfect-scores.jsonl')
    const perfectLines = exportedRows.map((row) => ({
      question_id: row.question_id,
      scores: row.candidate_session_ids.map((id) => (row.gold_session_ids.includes(id) ? 10 : 1)),
    }))
    writeFileSync(perfectScoresPath, `${perfectLines.map((r) => JSON.stringify(r)).join('\n')}\n`)

    const perfectStdout = execFileSync(
      'node',
      [scoreScript, '--export', exportPath, '--reranked', perfectScoresPath, '--k', '1', '--json'],
      { encoding: 'utf8' },
    )
    assert.ok(!perfectStdout.includes('PostgreSQL'))
    const perfect = JSON.parse(perfectStdout)
    assert.equal(perfect.harness, 'longmemeval-rerank-score')
    assert.equal(perfect.scored, 5)
    assert.equal(perfect.reranked.metrics.session_recall_at_1, 1)
    assert.equal(perfect.reranked.metrics.session_mrr, 1)
    assert.equal(perfect.reranked.metrics.session_recall_all_at_5, 1)
    assert.equal(perfect.reranked.metrics.session_recall_all_at_10, 1)
    assert.equal(perfect.reranked.metrics.session_ndcg_any_at_5, 1)
    assert.equal(perfect.reranked.metrics.session_ndcg_any_at_10, 1)
    assert.equal(
      perfect.delta.metrics.session_mrr,
      +(1 - perfect.baseline.metrics.session_mrr).toFixed(4),
    )

    // Synthetic reranker #2 (ranked_session_ids format): put every non-gold session BEFORE gold.
    const worstIdsPath = join(dir, 'reranked-worst-ids.jsonl')
    const worstLines = exportedRows.map((row) => {
      const goldSet = new Set(row.gold_session_ids)
      const nonGold = row.candidate_session_ids.filter((id) => !goldSet.has(id))
      const gold = row.candidate_session_ids.filter((id) => goldSet.has(id))
      return { question_id: row.question_id, ranked_session_ids: [...nonGold, ...gold] }
    })
    writeFileSync(worstIdsPath, `${worstLines.map((r) => JSON.stringify(r)).join('\n')}\n`)

    const worstStdout = execFileSync(
      'node',
      [scoreScript, '--export', exportPath, '--reranked', worstIdsPath, '--k', '1', '--json'],
      { encoding: 'utf8' },
    )
    const worst = JSON.parse(worstStdout)
    assert.equal(worst.reranked.metrics.session_recall_at_1, 0)
    assert.equal(worst.reranked.metrics.session_mrr, 0.5)
    assert.ok(worst.delta.metrics.session_mrr < 0)
    assert.equal(
      worst.delta.metrics.session_ndcg_any_at_5,
      +(
        worst.reranked.metrics.session_ndcg_any_at_5 - worst.baseline.metrics.session_ndcg_any_at_5
      ).toFixed(4),
    )
    assert.ok('information-extraction' in worst.baseline.by_ability)
    assert.ok('information-extraction' in worst.reranked.by_ability)
    assert.ok('information-extraction' in worst.delta.by_ability)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('exportRerankRows skips abstention and upstream no-target questions; scoreRerankComparison avoids NDCG inflation', () => {
  const syntheticQuestions = [
    {
      question_id: 'q_abs',
      question_type: 'single-session-user',
      question: 'Never happened?',
      answer_session_ids: [],
      haystack_sessions: [{ session_id: 's0', turns: [{ role: 'user', content: 'unrelated' }] }],
    },
    {
      question_id: 'q_asst_only',
      question_type: 'single-session-assistant',
      question: 'Assistant fact?',
      answer_session_ids: ['answer_1'],
      haystack_sessions: [
        {
          session_id: 'answer_1',
          turns: [{ role: 'assistant', content: 'assistant fact', has_answer: true }],
        },
      ],
    },
    {
      question_id: 'q_user',
      question_type: 'single-session-user',
      question: 'User fact?',
      answer_session_ids: ['answer_2'],
      haystack_sessions: [
        {
          session_id: 'answer_2',
          turns: [{ role: 'user', content: 'user fact', has_answer: true }],
        },
        { session_id: 'distractor', turns: [{ role: 'user', content: 'noise' }] },
      ],
    },
  ]

  const { rows, summary } = exportRerankRows(syntheticQuestions, {
    retriever: 'lexical',
    protocol: 'upstream',
    topK: 1,
  })
  assert.equal(summary.exported, 1)
  assert.equal(summary.abstention_skipped, 1)
  assert.equal(summary.no_target_skipped, 1)
  assert.equal(rows[0].question_id, 'q_user')
  assert.equal(rows[0].candidate_session_ids.length, 1)

  // Two gold sessions, only one present in candidate_session_ids -> ideal DCG must count BOTH.
  const scored = scoreRerankComparison(
    [
      {
        question_id: 'q_multi',
        ability: 'multi-session-reasoning',
        gold_session_ids: ['g1', 'g2'],
        candidate_session_ids: ['d1', 'g1'],
      },
    ],
    [{ question_id: 'q_multi', scores: [0.1, 0.9] }],
    { k: 1, protocol: 'answer-ids' },
  )
  // Baseline: ['d1', 'g1'] -> recall@1=0, mrr=0.5, recall_all@5=0, ndcg@5=(1/log2(2))/(1+1/log2(2))=0.5
  assert.equal(scored.baseline.metrics.session_recall_at_1, 0)
  assert.equal(scored.baseline.metrics.session_mrr, 0.5)
  assert.equal(scored.baseline.metrics.session_recall_all_at_5, 0)
  assert.equal(scored.baseline.metrics.session_ndcg_any_at_5, 0.5)
  // Reranked: ['g1', 'd1'] -> recall@1=1, mrr=1, recall_all@5=0, ndcg@5=1/(1+1)=0.5 (NOT inflated to 1.0!)
  assert.equal(scored.reranked.metrics.session_recall_at_1, 1)
  assert.equal(scored.reranked.metrics.session_mrr, 1)
  assert.equal(scored.reranked.metrics.session_recall_all_at_5, 0)
  assert.equal(scored.reranked.metrics.session_ndcg_any_at_5, 0.5)
  assert.equal(scored.delta.metrics.session_recall_at_1, 1)
  assert.equal(scored.delta.metrics.session_mrr, 0.5)
  assert.equal(scored.delta.metrics.session_ndcg_any_at_5, 0)

  // paper protocol exports every question (including abstention), matching longmemeval.mjs.
  const paperExport = exportRerankRows(syntheticQuestions, {
    retriever: 'lexical',
    protocol: 'paper',
    topK: 5,
  })
  assert.equal(paperExport.summary.exported, 3)
  assert.equal(paperExport.summary.abstention_skipped, 0)

  // ranked_session_ids must be a permutation of candidate_session_ids (no dropped or invented IDs).
  assert.throws(
    () =>
      scoreRerankComparison(
        [
          {
            question_id: 'q_perm',
            ability: 'information-extraction',
            gold_session_ids: ['g1', 'g2'],
            candidate_session_ids: ['d1', 'g1'],
          },
        ],
        [{ question_id: 'q_perm', ranked_session_ids: ['g1', 'g2'] }],
        { k: 1, protocol: 'answer-ids' },
      ),
    ContentFreeError,
  )
  assert.throws(
    () =>
      scoreRerankComparison(
        [
          {
            question_id: 'q_dup',
            ability: 'information-extraction',
            gold_session_ids: ['g1'],
            candidate_session_ids: ['d1', 'g1'],
          },
        ],
        [{ question_id: 'q_dup', ranked_session_ids: ['g1', 'g1'] }],
        { k: 1, protocol: 'answer-ids' },
      ),
    ContentFreeError,
  )
})
