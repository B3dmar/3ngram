// SPDX-License-Identifier: Apache-2.0
// LongMemEval QA through the Batch API (#535), against a fake Batch API: no
// network, no model. Submit, poll, judge, score; run-id naming so a lost
// response, a failed save or a later page never loses or duplicates a paid
// object; cleanup by run id; ids-only state; content-free errors.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { ContentFreeError } from '../src/content-free-error.mjs'
import { createBatchClient } from '../src/openai-batch.mjs'
import { parseBatchOutput, readerRequest } from '../src/qa.mjs'
import {
  batchFailure,
  cleanupRun,
  collectRun,
  costBound,
  enqueuedTokens,
  runCommand,
  splitParts,
  submitOptions,
  submitRun,
  sweep,
} from '../src/qa-batch.mjs'

const { cases } = JSON.parse(
  readFileSync(new URL('../fixtures/qa-parity.json', import.meta.url), 'utf8'),
)
const entries = cases.map((c) => c.entry)
const loadEntries = async () => ({ dataset: 'oracle', sha256: 'abc', entries })
const PRICES = { usdIn: 1.25, usdOut: 5 }
const OPTIONS = {
  reader: 'gpt-4o-2024-08-06',
  judge: 'gpt-4o-2024-08-06',
  prices: PRICES,
  maxUsd: 5,
  runId: 'run1',
}
const SECRET = 'SECRET answer text'

/** One page of a cursor listing, newest first, as the API pages it. */
function page(items, search, size) {
  const after = new URLSearchParams(search).get('after')
  const start = after ? items.findIndex((item) => item.id === after) + 1 : 0
  const data = items.slice(start, start + size)
  return { data, has_more: start + size < items.length }
}

/** An in-memory Batch API with named files, tagged batches, paging and failure switches. */
function fakeOpenAI() {
  const files = new Map()
  const batches = new Map()
  const api = { files, batches, gets: 0, uploads: 0, creates: 0, pageSize: 100 }
  Object.assign(api, { uploadMode: 'ok', createMode: 'ok', nonJsonGet: false, hang: false })
  Object.assign(api, { cancelMode: 'ok', deleteMode: 'ok' })
  let next = 0
  const reply = (status, body) => new Response(JSON.stringify(body), { status })
  const newest = (map) => [...map.values()].reverse()
  api.fetch = async (url, init) => {
    if (api.hang) {
      return new Promise((_, reject) =>
        init.signal.addEventListener('abort', () => reject(init.signal.reason)),
      )
    }
    const { pathname, search } = new URL(url)
    const path = pathname.replace(/^\/v1/, '')
    const id = path.split('/')[2]
    if (init.method === 'POST' && path === '/files') {
      api.uploads++
      const file = init.body.get('file')
      const record = { id: `file-${++next}`, filename: file.name, text: await file.text() }
      files.set(record.id, record)
      // 'lost': the file is stored, but the response never reaches the caller.
      return api.uploadMode === 'lost'
        ? reply(502, { error: SECRET })
        : reply(200, { id: record.id })
    }
    if (init.method === 'GET' && path === '/files') {
      const listed = newest(files).map(({ id: fileId, filename }) => ({ id: fileId, filename }))
      return reply(200, page(listed, search, api.pageSize))
    }
    if (init.method === 'POST' && path === '/batches') {
      const { input_file_id, metadata } = JSON.parse(init.body)
      if (api.createMode === 'fail') return reply(500, { error: SECRET })
      if (typeof api.createMode === 'object') return reply(400, api.createMode)
      api.creates++
      const batch = { id: `batch-${++next}`, status: 'in_progress', input_file_id, metadata }
      batches.set(batch.id, batch)
      return api.createMode === 'lost' ? reply(502, { error: SECRET }) : reply(200, batch)
    }
    if (init.method === 'GET' && path === '/batches') {
      return reply(200, page(newest(batches), search, api.pageSize))
    }
    if (init.method === 'POST' && path.endsWith('/cancel') && batches.has(id)) {
      if (api.cancelMode === 'fail') return reply(500, { error: SECRET })
      batches.get(id).status = api.cancelMode === 'slow' ? 'cancelling' : 'cancelled'
      return reply(200, batches.get(id))
    }
    if (init.method === 'GET' && batches.has(id)) {
      api.gets++
      return api.nonJsonGet ? new Response(`not json ${SECRET}`) : reply(200, batches.get(id))
    }
    if (init.method === 'GET' && path.endsWith('/content') && files.has(id)) {
      return new Response(files.get(id).text)
    }
    if (init.method === 'DELETE' && api.deleteMode === 'fail') return reply(500, {})
    if (init.method === 'DELETE')
      return files.delete(id) ? reply(200, { deleted: true }) : reply(404, {})
    return reply(404, { error: SECRET })
  }
  /** Finish a batch, answering each request line with `answer(line)` (null for a refusal). */
  api.complete = (batchId, answer) => {
    const batch = batches.get(batchId)
    const lines = files
      .get(batch.input_file_id)
      .text.trim()
      .split('\n')
      .map((l) => JSON.parse(l))
    const out = lines.map((line) => {
      const content = answer(line)
      const message = content === null ? { content: null, refusal: 'no' } : { content }
      return JSON.stringify({
        custom_id: line.custom_id,
        response: {
          status_code: 200,
          body: { choices: [{ message }], usage: { prompt_tokens: 100, completion_tokens: 5 } },
        },
        error: null,
      })
    })
    const output = { id: `file-${++next}`, filename: 'batch_output.jsonl', text: out.join('\n') }
    files.set(output.id, output)
    Object.assign(batch, { status: 'completed', output_file_id: output.id })
  }
  return api
}

/** A state file in memory; `failAt` makes that save (1-based) throw, as a full disk would. */
function store(failAt) {
  const saves = []
  return {
    saves,
    last: () => saves.filter(Boolean).at(-1),
    save: (state) => {
      if (saves.length + 1 === failAt) {
        saves.push(null)
        throw new Error('disk full')
      }
      saves.push(structuredClone(state))
    },
  }
}

function setup({ failAt, timeoutMs } = {}) {
  const api = fakeOpenAI()
  const client = createBatchClient({
    baseUrl: 'https://api.test/v1/',
    apiKey: 'k',
    fetch: api.fetch,
    timeoutMs,
  })
  const disk = store(failAt)
  return { api, disk, deps: { client, loadEntries, parse: parseBatchOutput, save: disk.save } }
}

/** collect, then save-and-sweep, as the CLI does. */
async function step(state, deps) {
  const result = await collectRun(state, deps)
  return { ...result, state: await sweep(deps.client, result.state) }
}

test('a run submits the reader, then the judge, then scores; every batch file is deleted (#535)', async () => {
  const { api, disk, deps } = setup()
  let state = await submitRun(OPTIONS, deps)
  assert.deepEqual(
    disk.saves.map((s) => [s.stage, Boolean(s.reader_input_file), Boolean(s.reader_batch)]),
    [
      ['reader-start', false, false],
      ['reader-start', true, false],
      ['reader', true, true],
    ],
    'saved before the upload, after it, and after the batch exists',
  )
  assert.equal(api.files.get(state.reader_input_file).filename, 'lme-qa-run1-reader-1.jsonl')
  assert.deepEqual(api.batches.get(state.reader_batch).metadata, {
    harness: 'longmemeval-qa',
    run_id: 'run1',
    stage: 'reader-1',
  })
  assert.equal((await step(state, deps)).status, 'pending', 'still running')

  api.complete(state.reader_batch, (line) => `answer for ${line.custom_id}`)
  let result = await step(state, deps)
  assert.equal(result.status, 'judging')
  state = result.state
  assert.deepEqual(state.reader_usage, { prompt_tokens: 700, completion_tokens: 35 })

  api.complete(state.judge_batch, (line) => (line.custom_id === 'q-order' ? 'No.' : 'Yes'))
  result = await step(state, deps)
  assert.equal(result.status, 'done')
  const { metrics } = result
  assert.equal(metrics.upstream_judge, true)
  assert.equal(metrics.overall_accuracy, +(6 / 7).toFixed(4))
  assert.equal(metrics.cost_usd, +((1400 * 1.25 + 70 * 5) / 1e6).toFixed(4))
  assert.equal(api.files.size, 0, 'inputs and outputs deleted at OpenAI')
  for (const value of [result.state, metrics, ...disk.saves]) {
    const text = JSON.stringify(value)
    assert.equal(text.includes('Synthetic question'), false)
    assert.equal(text.includes('answer for'), false)
  }
  // Done is final: a repeat returns the same metrics without touching the API.
  const gets = api.gets
  assert.deepEqual((await step(result.state, deps)).metrics, metrics)
  assert.equal(api.gets, gets)
})

/** A part budget that splits the fixture's reader requests into several parts. */
function smallParts() {
  const requests = entries.map((e) => readerRequest(e, { model: OPTIONS.reader, cot: false }))
  const partTokens = Math.max(...requests.map(enqueuedTokens))
  return { partTokens, parts: splitParts(requests, partTokens) }
}

/** Batches of the run still running or queued at the fake API. */
const running = (api) => [...api.batches.values()].filter((b) => b.status === 'in_progress')

test('the reader runs in parts, one batch at a time, under the queue budget', async () => {
  const { api, deps } = setup()
  const { partTokens, parts } = smallParts()
  assert.ok(parts.length > 1, 'the fixture splits')
  let state = await submitRun({ ...OPTIONS, partTokens }, deps)
  assert.deepEqual(state.reader_parts, parts)
  for (let k = 1; k <= parts.length; k++) {
    assert.equal(running(api).length, 1, 'never two reader batches at once')
    const batch = api.batches.get(state.reader_batch)
    assert.equal(batch.metadata.stage, `reader-${k}`)
    assert.equal(api.files.get(batch.input_file_id).filename, `lme-qa-run1-reader-${k}.jsonl`)
    assert.equal(
      api.files.get(batch.input_file_id).text.trim().split('\n').length,
      parts[k - 1][1] - parts[k - 1][0],
    )
    api.complete(state.reader_batch, (line) => `answer for ${line.custom_id}`)
    const result = await step(state, deps)
    assert.equal(result.status, k < parts.length ? 'started' : 'judging')
    state = result.state
  }
  api.complete(state.judge_batch, (line) => (line.custom_id === 'q-order' ? 'No.' : 'Yes'))
  const { status, metrics } = await step(state, deps)
  assert.equal(status, 'done')
  assert.equal(metrics.overall_accuracy, +(6 / 7).toFixed(4), 'the same score as one part')
  assert.equal(metrics.batches.reader.length, parts.length)
  assert.deepEqual(metrics.usage.reader, { prompt_tokens: 700, completion_tokens: 35 })
  assert.equal(api.files.size, 0, 'every part file deleted')
})

test('the token estimate counts bytes over three, framing and max_tokens; a lone large request is its own part', () => {
  const request = (bytes) => ({
    body: { messages: [{ content: 'a'.repeat(bytes) }], max_tokens: 10 },
  })
  assert.equal(enqueuedTokens(request(300)), 100 + 32 + 10)
  const sizes = [request(300), request(3000), request(300), request(300)]
  assert.deepEqual(splitParts(sizes, 300), [
    [0, 1],
    [1, 2],
    [2, 4],
  ])
  assert.deepEqual(splitParts([], 300), [])
})

test('a lost upload while starting the next part: the resume adopts it, no second one', async () => {
  const { api, disk, deps } = setup()
  const { partTokens } = smallParts()
  const state = await submitRun({ ...OPTIONS, partTokens }, deps)
  api.complete(state.reader_batch, () => 'an answer')
  api.uploadMode = 'lost'
  await assert.rejects(collectRun(state, deps), /POST \/files failed with status 502/)
  const saved = disk.last()
  assert.equal(saved.stage, 'reader-start')
  assert.equal(saved.reader_part, 1)
  assert.equal(saved.reader_results.length, 1, 'the finished part is kept')
  api.uploadMode = 'ok'
  const result = await step(saved, deps)
  assert.equal(result.status, 'started')
  assert.equal(api.uploads, 2, 'part 1 and part 2, each once')
  assert.equal(api.batches.get(result.state.reader_batch).metadata.stage, 'reader-2')
})

test('a later part that fails ends the run and deletes every part file', async () => {
  const { api, deps } = setup()
  const { partTokens } = smallParts()
  let state = await submitRun({ ...OPTIONS, partTokens }, deps)
  api.complete(state.reader_batch, () => 'an answer')
  state = (await step(state, deps)).state
  api.batches.get(state.reader_batch).status = 'expired'
  const result = await step(state, deps)
  assert.equal(result.status, 'failed')
  assert.match(result.state.failure, /^reader-2 batch \S+ ended expired$/)
  assert.equal(api.files.size, 0)
})

test('a run started before reader parts is refused before any call, and cleanup still removes it', async () => {
  const { api, deps } = setup()
  const state = await submitRun(OPTIONS, deps)
  // The earlier runner's shape: one batch tagged `reader`, no part fields.
  const batch = api.batches.get(state.reader_batch)
  batch.metadata.stage = 'reader'
  const { reader_parts, reader_part, reader_results, ...legacy } = state
  for (const stage of ['reader-start', 'reader', 'judge-start', 'judge']) {
    const before = { gets: api.gets, uploads: api.uploads, creates: api.creates }
    await assert.rejects(
      collectRun({ ...legacy, stage }, deps),
      /run run1 was started before reader parts: remove it with cleanup and submit again/,
    )
    assert.deepEqual({ gets: api.gets, uploads: api.uploads, creates: api.creates }, before)
  }
  const { state: cleaned } = await cleanupRun(legacy, deps)
  assert.equal(cleaned.stage, 'cleaned')
  assert.equal(batch.status, 'cancelled')
  assert.equal(api.files.size, 0)
})

test('an unwritable state file stops the run before anything is uploaded', async () => {
  const { api, deps } = setup({ failAt: 1 })
  await assert.rejects(submitRun(OPTIONS, deps), /state file could not be saved/)
  assert.equal(api.files.size, 0)
})

test('a save that fails after the upload: the resume adopts the named upload, no second one', async () => {
  const { api, disk, deps } = setup({ failAt: 2 })
  await assert.rejects(
    submitRun(OPTIONS, deps),
    /resume run run1 with collect, or remove it with cleanup/,
  )
  const saved = disk.last()
  assert.equal(saved.stage, 'reader-start')
  assert.equal(saved.reader_input_file, undefined, 'the id never reached the state')
  const result = await collectRun(saved, deps)
  assert.equal(result.status, 'started')
  assert.equal(api.uploads, 1, 'adopted by name, not uploaded again')
  assert.equal(api.creates, 1)
})

test('a lost upload response: the resume finds the upload by name', async () => {
  const { api, disk, deps } = setup()
  api.uploadMode = 'lost'
  await assert.rejects(submitRun(OPTIONS, deps), /POST \/files failed with status 502/)
  api.uploadMode = 'ok'
  const result = await collectRun(disk.last(), deps)
  assert.equal(result.status, 'started')
  assert.equal(api.uploads, 1)
  assert.equal(result.state.reader_input_file, [...api.files.keys()][0])
})

test('a lost create response: the resume adopts the tagged batch, found on a later page', async () => {
  const { api, disk, deps } = setup()
  api.pageSize = 1
  api.createMode = 'lost'
  await assert.rejects(submitRun(OPTIONS, deps), /failed with status 502/)
  // An unrelated, newer batch puts ours on page two.
  api.batches.set('batch-other', { id: 'batch-other', status: 'in_progress', metadata: {} })
  api.createMode = 'ok'
  const result = await collectRun(disk.last(), deps)
  assert.equal(result.status, 'started')
  assert.equal(api.creates, 1, 'adopted, never created twice')
  assert.equal(api.batches.get(result.state.reader_batch).metadata.run_id, 'run1')
})

test('an interrupted judge start resumes from the saved reader output', async () => {
  const { api, disk, deps } = setup()
  const state = await submitRun(OPTIONS, deps)
  api.complete(state.reader_batch, () => 'an answer')
  api.uploadMode = 'lost'
  await assert.rejects(collectRun(state, deps), /POST \/files failed with status 502/)
  const saved = disk.last()
  assert.equal(saved.stage, 'judge-start')
  api.uploadMode = 'ok'
  const result = await step(saved, deps)
  assert.equal(result.status, 'judging')
  assert.equal(api.uploads, 2, 'reader and judge, each once')
  const left = [...api.files.values()].map((f) => f.filename)
  assert.deepEqual(left, ['lme-qa-run1-judge.jsonl'], 'reader files deleted once the judge exists')
})

test('cleanup cancels the run and deletes everything named or attached to it', async () => {
  const { api, deps } = setup()
  const state = await submitRun(OPTIONS, deps)
  api.uploadMode = 'lost'
  const unrelated = { id: 'file-keep', filename: 'other.jsonl', text: '' }
  api.files.set(unrelated.id, unrelated)
  const { state: cleaned } = await cleanupRun(state, deps)
  assert.equal(cleaned.stage, 'cleaned')
  assert.equal(api.batches.get(state.reader_batch).status, 'cancelled')
  assert.deepEqual([...api.files.keys()], ['file-keep'], 'only the unrelated file is left')
})

test('a judge budget refusal ends the run as failed and lets the reader files go', async () => {
  const { api, deps } = setup()
  const state = await submitRun({ ...OPTIONS, judgePrices: { usdIn: 1e6, usdOut: 1e6 } }, deps)
  api.complete(state.reader_batch, () => 'an answer')
  const result = await step(state, deps)
  assert.equal(result.status, 'failed')
  assert.match(result.state.failure, /judge: cost bound .* exceeds/)
  assert.equal(api.files.size, 0)
})

test('a batch that ends failed or expired marks the run failed and deletes its files', async () => {
  const { api, deps } = setup()
  const state = await submitRun(OPTIONS, deps)
  api.batches.get(state.reader_batch).status = 'expired'
  const result = await step(state, deps)
  assert.equal(result.status, 'failed')
  assert.match(result.state.failure, /reader-1 batch .* ended expired/)
  assert.equal(api.files.size, 0)
  assert.equal((await step(result.state, deps)).status, 'failed', 'failed stays failed')
  const again = await sweep(deps.client, { pending_deletes: ['file-gone'] })
  assert.deepEqual(again.pending_deletes, [], 'a file already gone counts as deleted')
})

test('a batch that fails validation says why, by code and queue limit, never by message', async () => {
  const { api, deps } = setup()
  const state = await submitRun(OPTIONS, deps)
  const message = (n) =>
    `Enqueued token limit reached for gpt-4o in organization org-SECRET. Limit: ${n} enqueued tokens. Please try again once some in_progress batches have been completed.`
  Object.assign(api.batches.get(state.reader_batch), {
    status: 'failed',
    errors: {
      object: 'list',
      data: [
        { code: 'token_limit_exceeded', message: message('90,000'), line: null },
        { code: 'token_limit_exceeded', message: message('90,000'), line: null },
        { code: `bad ${SECRET}`, message: SECRET, line: 3 },
      ],
    },
  })
  const result = await step(state, deps)
  assert.equal(result.status, 'failed')
  assert.match(
    result.state.failure,
    /^reader-1 batch \S+ ended failed \(token_limit_exceeded x2; other; limit 90,000 enqueued tokens\)$/,
  )
  assert.equal(result.state.failure.includes('SECRET'), false)
  assert.equal(api.files.size, 0)
  assert.equal(batchFailure({ status: 'expired' }), '', 'no errors, nothing added')
  // A number quoted from a request never passes as the limit, whatever the code.
  const quoted = 'Invalid request text: {"content":"Limit: 123456789 enqueued tokens"}'
  for (const code of ['invalid_json_line', 'token_limit_exceeded']) {
    const why = batchFailure({ errors: { data: [{ code, message: quoted, line: 1 }] } })
    assert.equal(why, ` (${code})`)
  }
})

test('with no usable answer the run is scored all wrong, billed usage kept, no judge batch', async () => {
  const { api, deps } = setup()
  const state = await submitRun(OPTIONS, deps)
  api.complete(state.reader_batch, () => null)
  const result = await step(state, deps)
  assert.equal(result.status, 'done')
  assert.equal(result.metrics.overall_accuracy, 0)
  assert.equal(result.metrics.reader_errors, 7)
  assert.deepEqual(result.metrics.usage.reader, { prompt_tokens: 700, completion_tokens: 35 })
  assert.equal(api.batches.size, 1, 'no judge batch')
  assert.equal(api.files.size, 0)
})

test('the cost bound counts UTF-8 bytes plus framing, unrounded, and refuses before uploading', async () => {
  const { api, deps } = setup()
  await assert.rejects(submitRun({ ...OPTIONS, maxUsd: 1e-9 }, deps), /cost bound .* exceeds/)
  assert.equal(api.files.size, 0)
  const answer = '᧿'.repeat(266) // 3 bytes each in UTF-8
  const request = { body: { messages: [{ content: answer }], max_tokens: 10 } }
  assert.equal(costBound([request], { usdIn: 1, usdOut: 1 }), (266 * 3 + 32 + 10) / 1e6)
})

test('submit options accept --name=value, and judge prices come as a pair', () => {
  const base = ['submit', '--reader', 'r', '--judge', 'j', '--usd-in', '1', '--usd-out', '2']
  const options = submitOptions([
    ...base,
    '--max-usd=3',
    '--limit=1',
    '--judge-usd-in=4',
    '--judge-usd-out=5',
  ])
  assert.equal(options.limit, 1, 'a smoke run stays a smoke run')
  assert.equal(options.maxUsd, 3)
  assert.deepEqual(options.judgePrices, { usdIn: 4, usdOut: 5 })
  assert.throws(() => submitOptions([...base, '--max-usd=3', '--judge-usd-out=5']), /go together/)
  assert.throws(
    () => submitOptions([...base, '--max-usd', '3', '--limit=0']),
    /--limit needs a positive/,
  )
})

test('an API error names its code, parameter and queue limit, never its message', async () => {
  const { api, deps } = setup()
  const create = (error) => {
    api.createMode = { error }
    return deps.client.create('file-1', {}).catch((e) => e)
  }
  const limited = await create({
    message: `Enqueued token limit reached for gpt-4o in organization org-${SECRET.replaceAll(' ', '')}. Limit: 1,350,000 enqueued tokens. Please try again once some in_progress batches have been completed.`,
    type: 'invalid_request_error',
    param: null,
    code: 'token_limit_exceeded',
  })
  assert.ok(limited instanceof ContentFreeError)
  assert.equal(
    limited.message,
    'batch API POST /batches failed with status 400 (token_limit_exceeded; limit 1,350,000 enqueued tokens)',
  )
  const typed = await create({
    message: SECRET,
    type: 'invalid_request_error',
    param: 'metadata',
    code: null,
  })
  assert.equal(
    typed.message,
    'batch API POST /batches failed with status 400 (invalid_request_error; param metadata)',
  )
  const odd = await create({ message: SECRET, type: SECRET, param: SECRET, code: `x ${SECRET}` })
  assert.equal(odd.message, 'batch API POST /batches failed with status 400 (other; param other)')
  const quoted = await create({ message: 'Limit: 99 enqueued tokens', code: 'invalid_json_line' })
  assert.equal(quoted.message, 'batch API POST /batches failed with status 400 (invalid_json_line)')
  for (const error of [limited, typed, odd, quoted])
    assert.equal(error.message.includes('SECRET'), false)
})

test('errors never quote content, and a stalled call times out', async () => {
  const { api, deps } = setup()
  const state = await submitRun(OPTIONS, deps)
  api.nonJsonGet = true
  const notJson = await collectRun(state, deps).catch((e) => e)
  assert.ok(notJson instanceof ContentFreeError)
  assert.match(notJson.message, /response is not JSON/)
  const missing = await deps.client.content('nope').catch((e) => e)
  assert.match(missing.message, /failed with status 404/)
  let badLine
  try {
    parseBatchOutput(`{"custom_id": "q1", ${SECRET}`)
  } catch (error) {
    badLine = error
  }
  assert.ok(badLine instanceof ContentFreeError)
  for (const error of [notJson, missing, badLine]) {
    assert.equal(error.message.includes('SECRET'), false)
  }
  const slow = setup({ timeoutMs: 20 })
  slow.api.hang = true
  await assert.rejects(slow.deps.client.get('batch-1'), /GET \/batches: TimeoutError/)
  assert.throws(() => createBatchClient({ apiKey: '' }), /API key is required/)
})

/** A state file on disk, as the CLI keeps it, in a directory removed after the test. */
function onDisk(t, state) {
  const dir = mkdtempSync(join(tmpdir(), 'qa-lock-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const statePath = join(dir, 'run.json')
  if (state) writeFileSync(statePath, JSON.stringify(state))
  return {
    statePath,
    lock: `${statePath}.lock`,
    read: () => JSON.parse(readFileSync(statePath, 'utf8')),
    run: (command, deps) => runCommand({ command, statePath, options: OPTIONS }, deps),
  }
}

test('overlapping commands pay for one judge batch; the second is refused (#538)', async (t) => {
  const { api, deps } = setup()
  const disk = onDisk(t)
  await disk.run('submit', deps)
  api.complete(disk.read().reader_batch, () => 'an answer')
  // Hold the first collect inside its judge upload until the others have tried.
  const arrived = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const client = createBatchClient({
    baseUrl: 'https://api.test/v1',
    apiKey: 'k',
    fetch: async (url, init) => {
      if (init.method === 'POST' && url.endsWith('/files')) {
        arrived.resolve()
        await resume.promise
      }
      return api.fetch(url, init)
    },
  })
  const first = disk.run('collect', { ...deps, client })
  await arrived.promise
  for (const command of ['collect', 'cleanup', 'submit']) {
    await assert.rejects(disk.run(command, deps), /state file is locked.*which is still running/)
  }
  resume.resolve()
  assert.equal((await first).status, 'judging')
  assert.equal(api.creates, 2, 'one reader batch and one judge batch')
  assert.equal(existsSync(disk.lock), false, 'released')
  assert.equal((await disk.run('collect', deps)).status, 'pending')
  assert.equal(api.creates, 2)
})

test('the lock is released when a command fails', async (t) => {
  const { api, deps } = setup()
  const disk = onDisk(t)
  api.uploadMode = 'lost'
  await assert.rejects(disk.run('submit', deps), /status 502/)
  assert.equal(existsSync(disk.lock), false)
  api.uploadMode = 'ok'
  assert.equal((await disk.run('collect', deps)).status, 'started')
})

test('a lock left behind is refused and kept, saying what is known about its holder', async (t) => {
  const { api, deps } = setup()
  const disk = onDisk(t)
  const { pid } = spawnSync(process.execPath, ['-e', ''])
  for (const [left, why] of [
    [{ pid, host: hostname() }, /pid \d+ on .*no longer running on this host.*delete the lock/],
    [{ pid, host: 'elsewhere' }, /on elsewhere .*cannot be checked from this host/],
    ['', /held by a holder that cannot be read/],
  ]) {
    const text = left && JSON.stringify(left)
    writeFileSync(disk.lock, text)
    await assert.rejects(disk.run('submit', deps), why)
    assert.equal(readFileSync(disk.lock, 'utf8'), text, 'never taken over')
  }
  assert.equal(api.uploads, 0)
})

test('two processes: the second is refused, and a signal releases the first lock', async (t) => {
  // A provider that never answers the first process, so it stays inside its
  // command. A second one that gets this far is refused here, so it cannot hang.
  let arrived
  const server = createServer((_request, response) => {
    if (!arrived) return response.writeHead(500).end()
    arrived()
    arrived = undefined
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const disk = onDisk(t, { stage: 'reader', run_id: 'run1' })
  const cli = fileURLToPath(new URL('../src/qa-batch.mjs', import.meta.url))
  const start = () => {
    const child = spawn(process.execPath, [cli, 'cleanup', '--state', disk.statePath], {
      env: {
        LLM_GATEWAY_URL: `http://127.0.0.1:${server.address().port}/v1`,
        LLM_GATEWAY_API_KEY: 'fake',
      },
    })
    t.after(() => child.kill('SIGKILL'))
    let stderr = ''
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    const closed = once(child, 'close').then(([code, signal]) => ({ code, signal, stderr }))
    return { child, closed }
  }
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    const request = new Promise((resolve) => {
      arrived = resolve
    })
    const first = start()
    await request
    const second = await start().closed
    assert.equal(second.code, 2)
    assert.match(second.stderr, /state file is locked.*cleanup.*which is still running/)
    first.child.kill(signal)
    assert.equal((await first.closed).signal, signal)
    assert.equal(existsSync(disk.lock), false, `released on ${signal}`)
  }
})

test('a failed cancel is reported and keeps the run cleaning until it works (#538)', async (t) => {
  const { api, deps } = setup()
  const disk = onDisk(t)
  await disk.run('submit', deps)
  api.cancelMode = 'fail'
  await assert.rejects(
    disk.run('cleanup', deps),
    /stays cleaning, cancel failed .*batch-\d+: batch API POST \/batches failed with status 500/,
  )
  assert.equal(disk.read().stage, 'cleaning')
  assert.equal((await disk.run('collect', deps)).status, 'cleaning', 'not done, nothing resumed')
  assert.equal(api.creates, 1)
  api.cancelMode = 'ok'
  assert.equal((await disk.run('cleanup', deps)).status, 'cleaned')
})

test('a slow cancel stays cleaning until the batch is final, then its late output goes', async (t) => {
  const { api, deps } = setup()
  const disk = onDisk(t)
  await disk.run('submit', deps)
  const batch = api.batches.get(disk.read().reader_batch)
  api.cancelMode = 'slow'
  for (let i = 0; i < 2; i++) {
    const summary = await disk.run('cleanup', deps)
    assert.deepEqual([summary.status, summary.running_batches], ['cleaning', 1])
  }
  api.files.set('file-late', { id: 'file-late', filename: 'batch_output.jsonl', text: '' })
  Object.assign(batch, { status: 'cancelled', output_file_id: 'file-late' })
  assert.equal((await disk.run('cleanup', deps)).status, 'cleaned')
  assert.equal(api.files.size, 0)
})

test('files that cannot be deleted keep the run cleaning until they are gone', async (t) => {
  const { api, deps } = setup()
  const disk = onDisk(t)
  await disk.run('submit', deps)
  api.deleteMode = 'fail'
  const summary = await disk.run('cleanup', deps)
  assert.deepEqual([summary.status, summary.pending_deletes], ['cleaning', 1])
  api.deleteMode = 'ok'
  assert.equal((await disk.run('cleanup', deps)).status, 'cleaned')
  assert.equal(api.files.size, 0)
})

test('state files written before `cleaning` still load and are checked again', async (t) => {
  const { api, deps } = setup()
  const state = await submitRun(OPTIONS, deps)
  // The old code could write `cleaned` although its cancel had failed.
  const disk = onDisk(t, { ...state, stage: 'cleaned' })
  assert.equal((await disk.run('collect', deps)).status, 'cleaned')
  api.cancelMode = 'slow'
  assert.equal((await disk.run('cleanup', deps)).status, 'cleaning')
  // A scored run returns to `done` once clean, metrics intact.
  const metrics = { overall_accuracy: 1 }
  const scored = onDisk(t, { stage: 'done', run_id: 'run2', metrics, pending_deletes: [] })
  assert.equal((await scored.run('cleanup', deps)).status, 'done')
  assert.deepEqual(scored.read().metrics, metrics)
})
