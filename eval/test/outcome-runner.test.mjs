// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { appendFile, mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { databaseCopies } from '../../packages/db/scripts/database-copies.mjs'
import { AGENT_TOOLS, agentArgs, agentEnv } from '../src/outcome/agent.mjs'
import { ARMS, NOTES_PATH, prepareArm } from '../src/outcome/arms.mjs'
import { createBudget } from '../src/outcome/budget.mjs'
import { asNotes, corpus, SETUPS, storingGroups } from '../src/outcome/corpus.mjs'
import { openJournal } from '../src/outcome/journal.mjs'
import { assertLocalDatabase, withDatabase } from '../src/outcome/memory.mjs'
import { planCells, runCells } from '../src/outcome/run.mjs'
import { TASKS, taskById } from '../src/outcome/tasks.mjs'
import { readTranscript } from '../src/outcome/transcript.mjs'
import { writeFiles } from '../src/outcome/workspace.mjs'

const task = taskById('prefixed-ids')
const lines = (...events) => events.map((event) => JSON.stringify(event)).join('\n')
const use = (id, name, input) => ({
  type: 'assistant',
  message: { content: [{ type: 'tool_use', id, name, input }] },
})
const answer = (id, content) => ({
  type: 'user',
  message: { content: [{ type: 'tool_result', tool_use_id: id, content }] },
})
const connected = {
  type: 'system',
  subtype: 'init',
  plugins: [{ name: 'x', path: 'builtin' }],
  mcp_servers: [{ name: 'memory', status: 'connected' }],
}
const ended = { type: 'result', subtype: 'success', total_cost_usd: 0.02, usage: {} }

test('only the prompt arm states the rule, and notes and memory get matching instructions', () => {
  for (const each of TASKS) {
    const arm = (name) => prepareArm(name, each, 1)
    assert.equal(arm('none').prompt, each.prompt)
    assert.ok(arm('prompt').prompt.includes(each.rule.content))
    for (const name of ['none', 'notes', 'memory']) {
      assert.ok(!arm(name).prompt.includes(each.rule.content), `${each.id} ${name}`)
    }
    assert.ok(arm('notes').files[NOTES_PATH].includes(each.rule.content))
    assert.ok(arm('memory').decisions.some(({ content }) => content === each.rule.content))
    const generic = (text) => text.replace(/recorded in .*?\. Consult/, 'recorded in X. Consult')
    assert.equal(generic(arm('notes').prompt), generic(arm('memory').prompt))
  }
})

test('the corpus has no duplicates and its order depends only on the seed', () => {
  const topics = corpus(1).map(({ topic }) => topic)
  assert.equal(new Set(topics).size, topics.length)
  assert.deepEqual(corpus(1), corpus(1))
  assert.notDeepEqual(corpus(1), corpus(2))
})

test('a large corpus holds each rule once, after its outdated answer, among other services', () => {
  const letters = (text) => text.toLowerCase().replace(/[^a-z0-9]/g, '')
  for (const seed of [1, 2, 3]) {
    const entries = corpus(seed, 'large')
    assert.ok(entries.length > 2_000)
    assert.equal(new Set(entries.map(({ content }) => content)).size, entries.length)
    const dates = entries.map(({ date }) => date)
    assert.deepEqual(dates, [...dates].sort())
    const texts = entries.map(({ content }) => letters(content))
    for (const { id, rule, outdated } of TASKS) {
      // What the transcript looks for must point at one entry only.
      const places = [outdated, rule.content].map((text) => {
        const probe = letters(text).slice(0, 60)
        assert.equal(texts.filter((each) => each.includes(probe)).length, 1, id)
        return texts.findIndex((each) => each.includes(probe))
      })
      assert.ok(places[0] < places[1], `${id}: the outdated answer comes first`)
      assert.equal(entries[places[1]].replaces, entries[places[0]])
      assert.ok(entries.filter(({ topic }) => topic === rule.topic).length > 40, id)
    }
  }
  assert.deepEqual(corpus(1, 'large'), corpus(1, 'large'))
})

test('every setup treats the arms alike, and only a told one says to look', () => {
  for (const [setup, { large, told }] of Object.entries(SETUPS)) {
    const [none, notes, memory, prompt] = ARMS.map((arm) => prepareArm(arm, task, 1, setup))
    const generic = (text) => text.replace(/recorded in .*?\.(?= Consult|$)/, 'recorded in X.')
    assert.equal(generic(notes.prompt), generic(memory.prompt))
    assert.equal(notes.prompt.includes('Consult'), told)
    assert.equal(notes.files[NOTES_PATH], asNotes(memory.decisions))
    for (const { files } of [none, notes, memory, prompt]) {
      assert.equal('package.json' in files, large)
    }
  }
  const large = prepareArm('notes', task, 1, 'large').files[NOTES_PATH]
  assert.match(
    large,
    /\| Harbor \| Format of generated ids\n\nHarbor: Every .*\n\nReplaces the Harbor/,
  )
})

test('the transcript separates not looking, looking in vain, and finding the rule', () => {
  const rule = task.rule
  const memory = (...events) => readTranscript(lines(...events, ended), { arm: 'memory', rule })
  const search = use('1', 'mcp__memory__search', { query: 'ids' })
  const hit = answer('1', [{ type: 'text', text: JSON.stringify({ content: rule.content }) }])
  const flags = ({ looked, found }) => [looked, found]
  assert.deepEqual(flags(memory(use('1', 'mcp__memory__remember', {}))), [false, false])
  assert.deepEqual(flags(memory(search, answer('1', 'nothing'))), [true, false])
  assert.deepEqual(flags(memory(search, hit)), [true, true])
  const notes = (...events) => readTranscript(lines(...events, ended), { arm: 'notes', rule })
  assert.deepEqual(flags(notes(use('1', 'Read', { file_path: 'src/orders.mjs' }))), [false, false])
  const read = use('1', 'Read', { file_path: `/w/${NOTES_PATH}` })
  assert.deepEqual(flags(notes(read, answer('1', `7\t${rule.content}`))), [true, true])
  assert.deepEqual(flags(readTranscript('not json', { arm: 'none', rule })), [null, null])
  assert.equal(readTranscript('not json', { arm: 'none', rule }).costUsd, null)
})

test('the transcript shows when the outdated answer came back', () => {
  const read = use('1', 'Grep', { path: NOTES_PATH })
  const found = (text) => {
    const row = readTranscript(lines(read, answer('1', text), ended), { ...task, arm: 'notes' })
    return [row.found, row.foundOutdated]
  }
  assert.deepEqual(found(task.outdated), [false, true])
  assert.deepEqual(found(`${task.outdated} ${task.rule.content}`), [true, true])
  assert.equal(readTranscript('', { ...task, arm: 'none' }).foundOutdated, null)
})

test('the budget refuses a run that could pass the cap and charges a silent run in full', () => {
  const budget = createBudget({ totalUsd: 1, perRunUsd: 0.4 })
  budget.charge(0.1)
  budget.charge(null)
  assert.equal(budget.spent(), 0.5)
  assert.equal(budget.canStart(), true)
  budget.charge(0.2)
  assert.equal(budget.canStart(), false)
  const overshot = createBudget({ totalUsd: 1, perRunUsd: 0.1 })
  overshot.charge(0.6) // passed its own cap, so the next run may as well
  assert.equal(overshot.canStart(), false)
  for (const totalUsd of [undefined, Number.NaN, 0, -1]) {
    assert.throws(() => createBudget({ totalUsd, perRunUsd: 1 }), /totalUsd/)
  }
})

test('the agent gets file tools only, a cap, and none of the machine setup', () => {
  const args = agentArgs({ model: 'm', perRunUsd: 0.5, mcpConfig: '/h/mcp.json' })
  for (const flag of [
    '--setting-sources=',
    '--restricted',
    '--strict-mcp-config',
    '--max-budget-usd=0.5',
  ]) {
    assert.ok(args.includes(flag), flag)
  }
  assert.ok(!/Bash|Web/.test(AGENT_TOOLS))
  const env = agentEnv('/h', { PATH: '/bin', ANTHROPIC_API_KEY: 'k', DATABASE_URL: 'secret' })
  assert.equal(env.HOME, '/h')
  assert.equal(env.CLAUDE_CONFIG_DIR, '/h')
  assert.equal(env.ANTHROPIC_API_KEY, 'k')
  assert.equal(env.DATABASE_URL, undefined)
})

test('the memory arm refuses a missing database or one on another machine', () => {
  const local = 'postgres://u:p@127.0.0.1:5432/x'
  const remote = 'postgres://u:p@db.example.com/x'
  const check = (url, owner) => () =>
    assertLocalDatabase({ DATABASE_URL: url, DATABASE_URL_UNPOOLED: owner })
  assert.doesNotThrow(check(local, local))
  assert.throws(check(remote, local), /on this machine/)
  assert.throws(check(local, remote), /on this machine/)
  assert.throws(check('socket://127.0.0.1', local), /on this machine/)
  assert.throws(check(`${local}?host=db.example.com`, local), /on this machine/)
  assert.throws(check('postgres://u:se#cret@x', local), (error) => !/cret/.test(error.message))
  assert.throws(check(local, undefined), /needs DATABASE_URL_UNPOOLED/)
})

test('a copy keeps the server and the sign-in and changes only the database', () => {
  const env = { DATABASE_URL: 'postgres://a:b@127.0.0.1:5432/x', OTHER: '1' }
  const moved = withDatabase({ ...env, DATABASE_URL_UNPOOLED: env.DATABASE_URL }, 'y')
  assert.equal(moved.DATABASE_URL, 'postgres://a:b@127.0.0.1:5432/y')
  assert.equal(moved.DATABASE_URL_UNPOOLED, moved.DATABASE_URL)
  assert.equal(moved.OTHER, '1')
})

test('a plan covers every task, arm and repeat once', () => {
  const cells = planCells({ split: 'pilot', repeats: 2 })
  const pilots = TASKS.filter(({ split }) => split === 'pilot').length
  assert.equal(cells.length, pilots * ARMS.length * 2)
  assert.equal(new Set(cells.map((cell) => JSON.stringify(cell))).size, cells.length)
  assert.throws(() => planCells({ split: 'pilot', repeats: 0 }), /repeats/)
  assert.throws(() => planCells({ split: 'pilot', arms: ['x'], repeats: 1 }), /unknown arm/)
})

const notesIn = (cwd) => readFile(join(cwd, NOTES_PATH), 'utf8').catch(() => '')
const openMemory = async () => ({ mcpServer: { command: 'x' } })
/** Runs cells against a journal file in a temp folder and returns the outcome and its lines. */
async function runWith(cells, { path, totalUsd = 1, ...options }) {
  const folder = await mkdtemp(join(tmpdir(), 'outcome-test-'))
  const file = path ?? join(folder, 'out.jsonl')
  const budget = createBudget({ totalUsd, perRunUsd: 0.1 })
  const journal = await openJournal(file, budget, 'm')
  const outcome = await runCells(cells, { model: 'm', openMemory, budget, journal, ...options })
  const text = await readFile(file, 'utf8').catch(() => '')
  const rows = text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
  return { file, outcome, rows, results: rows.filter((row) => !row.started) }
}
const cellsFor = (arm, count) =>
  Array.from({ length: count }, (_, repeat) => ({ taskId: task.id, arm, repeat }))

test('cells run end to end with a fake agent', async () => {
  const agent = async ({ prompt, cwd }) => {
    const rule = prompt.includes(task.rule.content) || (await notesIn(cwd)).includes('ord_')
    await writeFiles(cwd, rule ? task.solutions.followed : task.solutions.violated)
    return lines(connected, ended)
  }
  const cells = ARMS.map((arm) => ({ taskId: task.id, arm, repeat: 0 }))
  const { outcome, results } = await runWith(cells, { agent })
  const expected = { completed: 4, alreadyDone: 0, left: 0, stopped: null, spentUsd: 0.08 }
  assert.deepEqual(outcome, expected)
  assert.deepEqual(
    results.map(({ arm, done, followed }) => [arm, done, followed]),
    [
      ['none', true, false],
      ['notes', true, true],
      ['memory', true, false],
      ['prompt', true, true],
    ],
  )
})

test('anything wrong with the setup stops the eval at once, also when the check fails too', async () => {
  const outcome = async (arm, ...events) => {
    const agent = async ({ cwd }) => {
      await writeFiles(cwd, { 'src/orders.mjs': 'not javascript' }) // the check throws as well
      return lines(...events)
    }
    const { outcome, results } = await runWith(cellsFor(arm, 3), { agent })
    return [results.length, outcome.stopped, results[0].checkError]
  }
  const plugin = { ...connected, plugins: [{ name: 'managed', path: '/Library/managed' }] }
  const hook = { type: 'system', subtype: 'hook_started', hook_name: 'SessionStart:startup' }
  const refused = { ...ended, is_error: true, total_cost_usd: 0 }
  const capped = { ...ended, subtype: 'error_max_budget_usd', is_error: true }
  const down = { ...connected, mcp_servers: [{ name: 'memory', status: 'failed' }] }
  assert.deepEqual(await outcome('none', plugin, ended), [1, 'foreign_setup', 'check_threw'])
  assert.deepEqual(await outcome('none', connected, hook, ended), [
    1,
    'foreign_setup',
    'check_threw',
  ])
  assert.deepEqual(await outcome('memory', down, ended), [1, 'memory_not_connected', 'check_threw'])
  assert.deepEqual(await outcome('none', connected, refused), [1, 'agent_failed', 'check_threw'])
  assert.deepEqual(await outcome('none'), [1, 'agent_failed', 'check_threw'])
  assert.deepEqual(await outcome('none', connected, capped), [3, null, 'check_threw'])
  assert.deepEqual(await outcome('memory', connected, ended), [3, null, 'check_threw'])
})

test('a missing agent stops after one charge, and failed seeding before any', async () => {
  const missing = async () => Promise.reject(new Error('ENOENT'))
  const first = await runWith(cellsFor('none', 3), { agent: missing })
  assert.deepEqual([first.outcome.stopped, first.outcome.spentUsd], ['agent_failed', 0.1])
  const second = await runWith(cellsFor('memory', 3), { agent: missing, openMemory: missing })
  assert.deepEqual([second.outcome.stopped, second.outcome.spentUsd], ['memory_setup_failed', 0])
  assert.equal(second.rows.length, 0)
})

test('each memory run closes its own database, also when the agent fails', async () => {
  let open = 0
  const counted = async () => {
    open += 1
    return { mcpServer: { command: 'x' }, close: async () => (open -= 1) }
  }
  const seen = []
  const agent = async () => {
    seen.push(open)
    if (seen.length === 2) throw new Error('crashed')
    return lines(connected, ended)
  }
  await runWith(cellsFor('memory', 3), { agent, openMemory: counted })
  assert.deepEqual([seen, open], [[1, 1], 0])
})

test('a clean-up that fails does not lose the result', async () => {
  const close = async () => Promise.reject(new Error('the database is gone'))
  const { outcome, results } = await runWith(cellsFor('memory', 2), {
    agent: async () => lines(connected, ended),
    openMemory: async () => ({ mcpServer: { command: 'x' }, close }),
  })
  assert.deepEqual([results.length, outcome.completed, outcome.stopped], [2, 2, null])
})

test('an outdated answer is always stored in an earlier group than its rule', () => {
  const entries = corpus(1, 'large')
  const pairs = entries.filter(({ replaces }) => replaces)
  const tight = pairs.flatMap((rule) => [rule.replaces, rule]) // each pair side by side
  for (const list of [entries, tight]) {
    const groups = storingGroups(list, 8)
    assert.deepEqual(groups.flat(), list)
    assert.ok(groups.every(({ length }) => length > 0 && length <= 8))
    const groupOf = (entry) => groups.findIndex((group) => group.includes(entry))
    for (const rule of pairs) assert.ok(groupOf(rule.replaces) < groupOf(rule))
  }
})

test('databases are copied only on this machine and only from a test database', async () => {
  const local = databaseCopies('postgres://u:p@127.0.0.1:1/x_test')
  await assert.rejects(local.copy('threengram'), /ends in _test/)
  await assert.rejects(local.copy('a"; x_test'), /ends in _test/)
  await assert.rejects(local.drop('threengram_test'), /not a copy/)
  for (const url of ['postgres://db.example.com/x', 'socket://localhost/x']) {
    assert.throws(() => databaseCopies(url), /this machine/)
  }
  assert.throws(() => databaseCopies('postgres://localhost/x?host=db.example.com'), /this machine/)
})

test('one output file holds one setup, and a file from before there were setups is small', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'outcome-test-'))
  const file = join(folder, 'out.jsonl')
  const budget = createBudget({ totalUsd: 1, perRunUsd: 0.1 })
  const old = { started: true, ...cellsFor('none', 1)[0], requestedModel: 'm', perRunUsd: 0.1 }
  await appendFile(file, `${JSON.stringify(old)}\n`)
  await openJournal(file, budget, 'm', 'small')
  await assert.rejects(openJournal(file, budget, 'm', 'large'), /another setup/)
})

test('running again keeps what is done and counts what was spent, cut-off runs included', async () => {
  const agent = async () => lines(connected, ended)
  const { file, outcome } = await runWith(cellsFor('none', 2), { agent })
  assert.equal(outcome.spentUsd, 0.04)
  const cutOff = { started: true, ...cellsFor('none', 3)[2], requestedModel: 'm', perRunUsd: 0.3 }
  await appendFile(file, `${JSON.stringify(cutOff)}\n`)
  const again = await runWith(cellsFor('none', 3), { agent, path: file })
  assert.equal(again.outcome.alreadyDone, 2)
  assert.equal(again.outcome.completed, 1)
  assert.equal(again.outcome.spentUsd.toFixed(2), '0.36') // 0.04, 0.30 for the cut-off run, 0.02
  const capped = await runWith(cellsFor('none', 9), { agent, path: file, totalUsd: 0.4 })
  assert.deepEqual([capped.outcome.stopped, capped.outcome.completed], ['budget', 0])
  const other = createBudget({ totalUsd: 1, perRunUsd: 0.1 })
  await assert.rejects(openJournal(file, other, 'another'), /another model/)
})

test('an output file that cannot be written stops the eval before the agent starts', async () => {
  let started = 0
  const agent = async () => {
    started += 1
    return lines(connected, ended)
  }
  await assert.rejects(runWith(cellsFor('none', 1), { agent, path: '/nowhere/out.jsonl' }))
  assert.equal(started, 0)
})

test('tokens are read when a run ends on its cap', () => {
  const model = { inputTokens: 5, cacheReadInputTokens: 90, outputTokens: 7 }
  const capped = { ...ended, subtype: 'error_max_budget_usd', modelUsage: { m: model } }
  const row = readTranscript(lines(connected, capped), { arm: 'none', rule: task.rule })
  assert.deepEqual([row.inputTokens, row.outputTokens, row.broken], [95, 7, false])
})

test('the command only prints a plan, and --run without a cap is refused', async () => {
  const script = new URL('../src/outcome/run.mjs', import.meta.url).pathname
  const run = (...args) => promisify(execFile)(process.execPath, [script, ...args], { env: {} })
  assert.equal(JSON.parse((await run()).stdout).dryRun, true)
  assert.equal(JSON.parse((await run('--setup', 'large')).stdout).setup, 'large')
  await assert.rejects(run('--setup', 'huge'), /unknown setup/)
  await assert.rejects(run('--run', '--model', 'm', '--out', 'x'), /totalUsd must be/)
})
