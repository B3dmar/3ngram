// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { AGENT_TOOLS, agentArgs, agentEnv } from '../src/outcome/agent.mjs'
import { ARMS, corpus, NOTES_PATH, prepareArm } from '../src/outcome/arms.mjs'
import { createBudget } from '../src/outcome/budget.mjs'
import { assertLocalDatabase } from '../src/outcome/memory.mjs'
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

test('the budget refuses a run that could pass the cap and charges a silent run in full', () => {
  const budget = createBudget({ totalUsd: 1, perRunUsd: 0.4 })
  budget.charge(0.1)
  budget.charge(null)
  assert.equal(budget.spent(), 0.5)
  assert.equal(budget.canStart(), true)
  budget.charge(0.2)
  assert.equal(budget.canStart(), false)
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
  const expected = { PATH: '/bin', ANTHROPIC_API_KEY: 'k', HOME: '/h', CLAUDE_CONFIG_DIR: '/h' }
  assert.deepEqual(env, expected)
})

test('the memory arm refuses a missing database or one on another machine', () => {
  const local = 'postgres://u:p@127.0.0.1:5432/x'
  const remote = 'postgres://u:p@db.example.com/x'
  const check = (url, owner) => () =>
    assertLocalDatabase({ DATABASE_URL: url, DATABASE_URL_UNPOOLED: owner })
  assert.doesNotThrow(check(local, local))
  assert.throws(check(remote, local), /on this machine/)
  assert.throws(check(local, remote), /on this machine/)
  assert.throws(check(`${local}?host=db.example.com`, local), /on this machine/)
  assert.throws(check(local, undefined), /needs DATABASE_URL_UNPOOLED/)
})

test('a plan covers every task, arm and repeat once', () => {
  const cells = planCells({ split: 'pilot', repeats: 2 })
  const pilots = TASKS.filter(({ split }) => split === 'pilot').length
  assert.equal(cells.length, pilots * ARMS.length * 2)
  assert.equal(new Set(cells.map((cell) => JSON.stringify(cell))).size, cells.length)
  assert.throws(() => planCells({ split: 'pilot', repeats: 0 }), /repeats/)
  assert.throws(() => planCells({ split: 'pilot', arms: ['x'], repeats: 1 }), /unknown arm/)
})

test('cells run end to end with a fake agent, and stop at the cap', async () => {
  const cells = ARMS.map((arm) => ({ taskId: task.id, arm, repeat: 0 }))
  const rows = []
  const agent = async ({ prompt, cwd }) => {
    const rule = prompt.includes(task.rule.content) || (await notesIn(cwd)).includes('ord_')
    await writeFiles(cwd, rule ? task.solutions.followed : task.solutions.violated)
    return lines(connected, ended)
  }
  const notesIn = (cwd) => readFile(join(cwd, NOTES_PATH), 'utf8').catch(() => '')
  const options = { model: 'm', agent, record: async (row) => rows.push(row) }
  const openMemory = async () => ({ mcpServer: { command: 'x' } })
  const total = await runCells(cells, {
    ...options,
    openMemory,
    budget: createBudget({ totalUsd: 1, perRunUsd: 0.1 }),
  })
  assert.deepEqual(total, { completed: 4, skipped: 0, stopped: null, spentUsd: 0.08 })
  assert.deepEqual(
    rows.map(({ arm, done, followed }) => [arm, done, followed]),
    [
      ['none', true, false],
      ['notes', true, true],
      ['memory', true, false],
      ['prompt', true, true],
    ],
  )
  const failing = await runCells(cells, {
    ...options,
    openMemory,
    agent: async () => Promise.reject(new Error('boom')),
    budget: createBudget({ totalUsd: 0.25, perRunUsd: 0.1 }),
  })
  assert.deepEqual(failing, { completed: 2, skipped: 2, stopped: 'budget', spentUsd: 0.2 })
  assert.equal(rows.at(-1).error, 'run_failed')
})

test('a foreign plugin or hook, or a memory server that is down, stops the whole run', async () => {
  const outcome = async (arm, ...events) => {
    const cells = [0, 1].map((repeat) => ({ taskId: task.id, arm, repeat }))
    const { completed, stopped } = await runCells(cells, {
      model: 'm',
      agent: async () => lines(...events, ended),
      openMemory: async () => ({ mcpServer: { command: 'x' } }),
      record: async () => {},
      budget: createBudget({ totalUsd: 1, perRunUsd: 0.1 }),
    })
    return [completed, stopped]
  }
  const plugin = { ...connected, plugins: [{ name: 'managed', path: '/Library/managed' }] }
  const hook = { type: 'system', subtype: 'hook_started', hook_name: 'SessionStart:startup' }
  assert.deepEqual(await outcome('none', plugin), [1, 'foreign_setup'])
  assert.deepEqual(await outcome('none', connected, hook), [1, 'foreign_setup'])
  assert.deepEqual(await outcome('memory', { ...connected, mcp_servers: [] }), [
    1,
    'memory_not_connected',
  ])
  assert.deepEqual(await outcome('memory', connected), [2, null])
})

test('the command only prints a plan, and --run without a cap is refused', async () => {
  const script = new URL('../src/outcome/run.mjs', import.meta.url).pathname
  const run = (...args) => promisify(execFile)(process.execPath, [script, ...args], { env: {} })
  assert.equal(JSON.parse((await run()).stdout).dryRun, true)
  await assert.rejects(run('--run', '--model', 'm', '--out', 'x'), /totalUsd must be/)
})
