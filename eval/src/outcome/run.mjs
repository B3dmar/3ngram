// SPDX-License-Identifier: Apache-2.0
// Agent-outcome eval runner (#800). Prints its plan and stops, unless it is given --run AND a
// spending cap. It is never wired into CI.
//
// Usage:
//   node eval/src/outcome/run.mjs --split pilot --repeats 2 [--arms none,notes,memory,prompt]
//     --run --max-usd <total> --max-usd-per-run <each> --model <full model id> --out <file.jsonl>
import { appendFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { runAgent } from './agent.mjs'
import { ARMS, prepareArm, shuffled } from './arms.mjs'
import { createBudget } from './budget.mjs'
import { createMemory } from './memory.mjs'
import { TASKS } from './tasks.mjs'
import { readTranscript } from './transcript.mjs'
import { checkWorkspace, withWorkspace, writeFiles } from './workspace.mjs'

/** Every task, arm and repeat, in a shuffled order so drift over a run hits all arms alike. */
export function planCells({ split, arms = ARMS, repeats, seed = 1 }) {
  for (const arm of arms) if (!ARMS.includes(arm)) throw new Error(`unknown arm: ${arm}`)
  if (!Number.isInteger(repeats) || repeats < 1) throw new Error('repeats must be 1 or more')
  const tasks = TASKS.filter((task) => task.split === split)
  if (tasks.length === 0) throw new Error(`no tasks in split: ${split}`)
  const cells = tasks.flatMap((task) =>
    Array.from({ length: repeats }, (_, repeat) =>
      arms.map((arm) => ({ taskId: task.id, arm, repeat })),
    ).flat(),
  )
  return shuffled(cells, seed)
}

/** One cell, start to finish. The record holds ids, flags and counts, never content. */
export async function runCell(cell, { model, perRunUsd, agent = runAgent, openMemory }) {
  const task = TASKS.find((candidate) => candidate.id === cell.taskId)
  const { prompt, files, decisions } = prepareArm(cell.arm, task, cell.repeat + 1)
  const memory = decisions ? await openMemory(decisions) : null
  const home = await mkdtemp(join(tmpdir(), 'outcome-home-'))
  try {
    return await withWorkspace(task, async (cwd) => {
      await writeFiles(cwd, files)
      const mcpServer = memory?.mcpServer
      const output = await agent({ prompt, cwd, home, model, perRunUsd, mcpServer })
      const transcript = readTranscript(output, { arm: cell.arm, rule: task.rule })
      return { ...cell, ...transcript, ...(await checkWorkspace(task.id, cwd)) }
    })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

/** Why the whole run must stop after this row, or null: later rows would be spoiled the same way. */
function stopReason(row) {
  if (row.foreign?.length > 0) return 'foreign_setup'
  if (row.arm === 'memory' && row.memoryStatus !== 'connected') return 'memory_not_connected'
  return null
}

/**
 * Runs cells one at a time until they are done, the next one no longer fits the budget, or a row
 * shows that the setup itself is wrong.
 */
export async function runCells(cells, { budget, record, ...options }) {
  let completed = 0
  let stopped = null
  for (const cell of cells) {
    if (!budget.canStart()) stopped = 'budget'
    if (stopped) break
    let row
    try {
      row = await runCell(cell, { ...options, perRunUsd: budget.perRunUsd })
    } catch {
      row = { ...cell, error: 'run_failed', costUsd: null }
    }
    budget.charge(row.costUsd)
    await record(row)
    completed += 1
    if (!row.error) stopped = stopReason(row)
  }
  return { completed, skipped: cells.length - completed, stopped, spentUsd: budget.spent() }
}

const say = (value) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)

async function main() {
  const { values } = parseArgs({
    options: {
      split: { type: 'string', default: 'pilot' },
      arms: { type: 'string', default: ARMS.join(',') },
      repeats: { type: 'string', default: '1' },
      seed: { type: 'string', default: '1' },
      run: { type: 'boolean', default: false },
      model: { type: 'string' },
      out: { type: 'string' },
      'max-usd': { type: 'string' },
      'max-usd-per-run': { type: 'string' },
    },
  })
  const arms = values.arms.split(',')
  const seed = Number(values.seed)
  const cells = planCells({ split: values.split, arms, repeats: Number(values.repeats), seed })
  if (!values.run) {
    say({ dryRun: true, split: values.split, arms, runs: cells.length })
    return
  }
  const budget = createBudget({
    totalUsd: Number(values['max-usd']),
    perRunUsd: Number(values['max-usd-per-run']),
  })
  if (!values.model || !values.out) throw new Error('--run needs --model and --out')
  if (!process.env.ANTHROPIC_API_KEY) throw new Error('--run needs ANTHROPIC_API_KEY')
  const openMemory = arms.includes('memory') ? await createMemory() : undefined
  const record = (row) => appendFile(values.out, `${JSON.stringify(row)}\n`)
  say(await runCells(cells, { budget, record, openMemory, model: values.model }))
  // The memory arm holds a database pool open; everything is written by now.
  process.exit(0)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main()
