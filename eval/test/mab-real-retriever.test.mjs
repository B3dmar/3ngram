// SPDX-License-Identifier: Apache-2.0
// Offline unit tests for MemoryAgentBench pluggable retrievers (lexical, bm25,
// real), EVAL_EMBED_CACHE propagation/lifecycle, clean exit-0 skip when
// DB/embedding env vars are absent, and invalid --retriever rejection (#616).

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { ContentFreeError } from '../src/content-free-error.mjs'
import { createCachingGateway } from '../src/embedding-cache.mjs'
import {
  parseRetrieverFlag,
  resolveMabRetriever,
  runDownloadEval,
  runFixtureEval,
  scoreDatasetWithRetriever,
} from '../src/memoryagentbench.mjs'
import { createRealRetriever } from '../src/retriever.mjs'
import { buildSyntheticMabParquet } from './parquet-fixture.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const cli = join(here, '../src/memoryagentbench.mjs')
const fixturePath = join(here, '../fixtures/memoryagentbench-subset.json')

async function loadSyntheticFixture() {
  return JSON.parse(await readFile(fixturePath, 'utf8'))
}

function makeFakeRealRetriever({ gateway, onRank } = {}) {
  const store = new Map()
  let nextId = 0
  let tenantCount = 0
  const remember = (_userId, input, _actor, opts) => {
    assert.equal(opts.gateway, gateway)
    const id = `m_${nextId++}`
    store.set(id, { userId: _userId, content: input.content })
    const settled = gateway.embed([input.content], 'memory.embed').then(() => true)
    return Promise.resolve({ id, embed: { settled } })
  }
  const search = async (userId, query, opts) => {
    assert.equal(opts.gateway, gateway)
    await gateway.embed([query], 'search')
    onRank?.(query)
    const q = new Set(query.toLowerCase().match(/[a-z0-9]+/g) ?? [])
    return [...store.entries()]
      .filter(([, v]) => v.userId === userId)
      .map(([id, { content }]) => {
        const words = content.toLowerCase().match(/[a-z0-9]+/g) ?? []
        const score = words.filter((w) => q.has(w)).length
        return { id, score }
      })
      .sort((a, b) => b.score - a.score)
  }
  return createRealRetriever({
    remember,
    search,
    makeTenant: () => Promise.resolve(`tenant-${tenantCount++}`),
    gateway,
    maxContentLength: 2000,
  })
}

function runCli(cliArgs, envOverrides = {}) {
  const env = { ...process.env }
  delete env.DATABASE_URL
  delete env.LLM_GATEWAY_API_KEY
  delete env.LLM_GATEWAY_URL
  delete env.EVAL_RETRIEVER
  delete env.EVAL_EMBED_CACHE
  Object.assign(env, envOverrides)
  return spawnSync('node', [cli, ...cliArgs], { encoding: 'utf8', env })
}

test('synthetic fixture supports lexical, bm25, and injected real retriever', async () => {
  const dataset = await loadSyntheticFixture()

  const lex = await runFixtureEval(dataset, { retriever: 'lexical', env: {} })
  assert.equal(lex.retriever, 'lexical')
  assert.equal(lex.metrics.accuracy, 1)
  assert.equal(lex.lexical_baseline, undefined)

  const bm25 = await runFixtureEval(dataset, { retriever: 'bm25', env: {} })
  assert.equal(bm25.retriever, 'bm25')
  assert.equal(bm25.instances, dataset.instances.length)
  assert.ok(bm25.metrics.accuracy >= 0 && bm25.metrics.accuracy <= 1)

  const seenQuestions = []
  const mockReal = {
    name: 'real',
    async rankSessions(question, sessions) {
      seenQuestions.push(question)
      // Reverse chronological order so newest session wins in our synthetic fixture.
      return [...sessions]
        .reverse()
        .map((s, idx) => ({ session_id: s.session_id, score: 10 - idx }))
    },
  }
  const real = await runFixtureEval(
    dataset,
    { retriever: 'real', env: {} },
    {
      resolveRetriever: async (name) => {
        assert.equal(name, 'real')
        return { retriever: mockReal, skipReason: null }
      },
    },
  )
  assert.equal(real.retriever, 'real')
  assert.equal(seenQuestions.length, dataset.instances.length)
  assert.equal(real.lexical_baseline.metrics.accuracy, 1)
  assert.ok(real.lexical_baseline.by_subset['conflict-resolution'])
})

test('CLI runs --retriever lexical and --retriever bm25 offline without credentials', () => {
  const lex = runCli(['--retriever', 'lexical', '--json'])
  assert.equal(lex.status, 0, lex.stderr)
  assert.equal(JSON.parse(lex.stdout.trim()).retriever, 'lexical')

  const bm25 = runCli(['--retriever=bm25', '--json'])
  assert.equal(bm25.status, 0, bm25.stderr)
  const parsed = JSON.parse(bm25.stdout.trim())
  assert.equal(parsed.retriever, 'bm25')
  assert.equal(parsed.harness, 'memoryagentbench-advisory')
})

async function writeTempParquetFixture(dir, sentinel) {
  const parquetPath = join(dir, 'mab_cr.parquet')
  const buf = buildSyntheticMabParquet(
    [
      [
        {
          context:
            'Here is a list of facts:\n' +
            `0. ${sentinel} deploys to staging-old.\n` +
            `1. ${sentinel} deploys to prod-eu.\n`,
          questions: [`Where does ${sentinel} deploy?`, `Confirm ${sentinel} target region?`],
          answers: [['prod-eu'], ['prod-eu']],
          source: 'factconsolidation_sh_6k',
          qaIds: ['q_0', 'q_1'],
        },
      ],
    ],
    { codec: 1, useDict: true },
  )
  await writeFile(parquetPath, buf)
  return async (subset) => ({
    path: parquetPath,
    cached: true,
    bytes: buf.length,
    sha256: 'b'.repeat(64),
    url: 'https://example.invalid/mab.parquet',
    subset,
  })
}

test('Parquet --download lane supports lexical, bm25, and injected real retriever', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mab-real-pq-'))
  try {
    const sentinel = 'PARQUET_PRIVATE_SENTINEL_8831'
    const ensureSubset = await writeTempParquetFixture(dir, sentinel)

    const lex = await runDownloadEval(
      ['conflict-resolution'],
      { retriever: 'lexical', env: {} },
      { ensureSubset },
    )
    assert.equal(lex.retriever, 'lexical')
    assert.equal(lex.overall.accuracy, 1)

    const bm25 = await runDownloadEval(
      ['conflict-resolution'],
      { retriever: 'bm25', env: {} },
      { ensureSubset },
    )
    assert.equal(bm25.retriever, 'bm25')
    assert.equal(bm25.questions_scored, 2)

    let prefilledHaystacks = 0
    const mockReal = {
      name: 'real',
      async prepare(items) {
        prefilledHaystacks = items.filter((item) => item.haystack_sessions.length > 0).length
      },
      async rankSessions(_q, sessions) {
        return [{ session_id: sessions[1].session_id, score: 0.99 }]
      },
      finish() {},
      stats: () => ({ hits: 4, misses: 0, live_calls: 0 }),
    }
    const real = await runDownloadEval(
      ['conflict-resolution'],
      { retriever: 'real', env: {} },
      { ensureSubset, resolveRetriever: async () => ({ retriever: mockReal, skipReason: null }) },
    )
    assert.equal(real.retriever, 'real')
    assert.equal(real.overall.accuracy, 1)
    assert.equal(prefilledHaystacks, 1, 'shared row haystack must be prefilled once')
    assert.deepEqual(real.embedding_cache, { hits: 4, misses: 0, live_calls: 0 })
    assert.equal(real.lexical_baseline.metrics.accuracy, 1)
    assert.equal(JSON.stringify(real).includes(sentinel), false)
    assert.equal(JSON.stringify(real).includes(dir), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('clean exit-0 skip when --retriever real lacks DB or gateway credentials', async () => {
  const dataset = await loadSyntheticFixture()
  const noDb = await runFixtureEval(dataset, {
    retriever: 'real',
    env: { LLM_GATEWAY_API_KEY: 'key' },
  })
  assert.equal(noDb.skipped, true)
  assert.match(noDb.skip_reason, /DATABASE_URL/)

  const noKey = await runFixtureEval(dataset, {
    retriever: 'real',
    env: { DATABASE_URL: 'postgres://localhost/test' },
  })
  assert.equal(noKey.skipped, true)
  assert.match(noKey.skip_reason, /LLM_GATEWAY_API_KEY/)

  let downloaded = false
  const dlSkip = await runDownloadEval(
    ['conflict-resolution'],
    { retriever: 'real', env: {} },
    {
      ensureSubset: async () => {
        downloaded = true
        throw new Error('must not download when skipping')
      },
    },
  )
  assert.equal(dlSkip.skipped, true)
  assert.equal(downloaded, false)

  const cliNoDb = runCli(['--retriever', 'real', '--json'], { LLM_GATEWAY_API_KEY: 'k' })
  assert.equal(cliNoDb.status, 0)
  assert.equal(cliNoDb.stdout, '')
  assert.match(cliNoDb.stderr, /--retriever=real: SKIP — DATABASE_URL not set/)

  const cliNoKey = runCli(['--download', '--retriever=real', '--json'], {
    DATABASE_URL: 'postgres://localhost/test',
  })
  assert.equal(cliNoKey.status, 0)
  assert.equal(cliNoKey.stdout, '')
  assert.match(cliNoKey.stderr, /--retriever=real: SKIP — LLM_GATEWAY_API_KEY not set/)

  const cliEnvReal = runCli(['--json'], { EVAL_RETRIEVER: 'real' })
  assert.equal(cliEnvReal.status, 0)
  assert.equal(cliEnvReal.stdout, '')
  assert.match(cliEnvReal.stderr, /--retriever=real: SKIP/)
})

function makeCachingResolver(onCacheEnv) {
  const makeLiveGateway = () => ({
    embed: async (texts) => ({
      embeddings: texts.map(() => [0.25, 0.5, 0.75, 1.0]),
      usage: { inputTokens: texts.length * 10 },
      model: 'test-embed-v1',
    }),
  })
  return async (name, env) => {
    assert.equal(name, 'real')
    onCacheEnv(env.EVAL_EMBED_CACHE)
    const gw = createCachingGateway(makeLiveGateway(), {
      file: env.EVAL_EMBED_CACHE,
      model: 'test-embed-v1',
      dimensions: 4,
    })
    return { retriever: makeFakeRealRetriever({ gateway: gw }), skipReason: null }
  }
}

test('EVAL_EMBED_CACHE propagates to resolver and caches real-retriever embeddings across runs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mab-embed-cache-'))
  try {
    const cacheFile = join(dir, 'mab-cache.jsonl')
    const dataset = await loadSyntheticFixture()
    let seenCacheEnv = null
    const resolveRetriever = makeCachingResolver((v) => {
      seenCacheEnv = v
    })
    const env = {
      DATABASE_URL: 'postgres://localhost/test',
      LLM_GATEWAY_API_KEY: 'test-key',
      EVAL_EMBED_CACHE: cacheFile,
    }
    const cold = await runFixtureEval(dataset, { retriever: 'real', env }, { resolveRetriever })
    assert.equal(seenCacheEnv, cacheFile)
    assert.equal(cold.retriever, 'real')
    assert.ok(cold.embedding_cache.live_calls >= 1)
    assert.ok(cold.embedding_cache.hits > 0)
    assert.equal(JSON.stringify(cold).includes(cacheFile), false)

    const warm = await runFixtureEval(dataset, { retriever: 'real', env }, { resolveRetriever })
    assert.equal(warm.embedding_cache.live_calls, 0, 'warm cache run must make zero live calls')
    assert.ok(warm.embedding_cache.hits > 0)
    assert.equal(warm.metrics.accuracy, cold.metrics.accuracy)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('scoreDatasetWithRetriever always calls finish() even when rankSessions throws', async () => {
  let finished = 0
  const failingRetriever = {
    name: 'real',
    async prepare() {},
    async rankSessions() {
      throw new Error('simulated failure')
    },
    finish() {
      finished++
    },
  }
  await assert.rejects(
    scoreDatasetWithRetriever(
      {
        instances: [
          {
            subset: 'conflict-resolution',
            question: 'q',
            answer: 'a',
            haystack_sessions: [{ session_id: 's1', turns: [{ role: 'user', content: 'a' }] }],
          },
        ],
      },
      { fixture: 'unit', retriever: failingRetriever },
    ),
    /simulated failure/,
  )
  assert.equal(finished, 1)
})

test('rejects invalid --retriever values without silent fallback to lexical', async () => {
  assert.equal(parseRetrieverFlag(['--json']), undefined)
  assert.equal(parseRetrieverFlag(['--retriever', '--json']), '')
  assert.equal(parseRetrieverFlag(['--retriever=']), '')
  assert.equal(parseRetrieverFlag(['--retriever=bm25']), 'bm25')

  await assert.rejects(resolveMabRetriever('bogus', {}), ContentFreeError)
  await assert.rejects(resolveMabRetriever('', {}), ContentFreeError)

  const cliBad = runCli(['--retriever', 'bogus', '--json'])
  assert.equal(cliBad.status, 2)
  assert.equal(cliBad.stdout, '')
  assert.match(cliBad.stderr, /unknown retriever: bogus/)

  const cliBare = runCli(['--retriever', '--json'])
  assert.equal(cliBare.status, 2)
  assert.match(cliBare.stderr, /unknown retriever: empty/)

  const cliEnvBad = runCli(['--json'], { EVAL_RETRIEVER: 'nope' })
  assert.equal(cliEnvBad.status, 2)
  assert.match(cliEnvBad.stderr, /unknown retriever: nope/)

  // Invalid --subset still fails with exit 2 even when --retriever real has no credentials.
  const cliBadSubset = runCli(['--download', '--subset', 'does-not-exist', '--retriever', 'real'])
  assert.equal(cliBadSubset.status, 2)
  assert.match(cliBadSubset.stderr, /unknown MAB subset/)
})
