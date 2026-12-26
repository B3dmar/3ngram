// SPDX-License-Identifier: Apache-2.0
// Agent-outcome eval runner (#800). Prints its plan and stops, unless it is given --run AND a
// spending cap. It is never wired into CI.
//
// Usage:
//   node eval/src/outcome/run.mjs --split pilot --repeats 2 [--arms none,notes,memory,prompt]
//     [--setup small|large|large-untold]
//     --run --max-usd <total> --max-usd-per-run <each> --model <full model id> --out <file.jsonl>
//
// The cap covers everything already recorded in --out, so running it again continues where it
// stopped and does not start a new budget. Exits 1 when it stopped early.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { runAgent } from './agent.mjs'
import { ARMS, prepareArm } from './arms.mjs'
import { createBudget } from './budget.mjs'
import { SETUPS, shuffled } from './corpus.mjs'
import { openJournal } from './journal.mjs'
import { createMemory } from './memory.mjs'
import { TASKS, taskById } from './tasks.mjs'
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
async function runCell(cell, { prepared, memory, model, perRunUsd, agent = runAgent }) {
  const task = taskById(cell.taskId)
  const home = await mkdtemp(join(tmpdir(), 'outcome-home-'))
  try {
    return await withWorkspace(task, async (cwd) => {
      await writeFiles(cwd, prepared.files)
      const { prompt } = prepared
      const output = await agent({ prompt, cwd, home, model, perRunUsd, ...memory })
      const transcript = readTranscript(output, { ...task, arm: cell.arm })
      const { done, followed, error: checkError } = await checkWorkspace(task.id, cwd)
      return { ...cell, ...transcript, done, followed, checkError }
    })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

/** Why the whole eval must stop after this row, or null: later rows would be spoiled the same way. */
function stopReason(row) {
  if (row.foreign?.length > 0) return 'foreign_setup'
  if (row.arm === 'memory' && row.memoryStatus && row.memoryStatus !== 'connected') {
    return 'memory_not_connected'
  }
  if (row.broken) return 'agent_failed'
  if (row.arm === 'memory' && !row.memoryStatus) return 'memory_not_connected'
  return null
}

/**
 * Runs cells one at a time until they are done, the next one no longer fits the budget, or
 * something shows that the setup is wrong. A row that stopped the eval carries `stop`, and its
 * cell runs again next time.
 */
export async function runCells(cells, { budget, journal, openMemory, setup, ...options }) {
  const waiting = cells.filter((cell) => !journal.isDone(cell))
  let completed = 0
  let stopped = null
  for (const cell of waiting) {
    if (!budget.canStart()) stopped = 'budget'
    if (stopped) break
    const prepared = prepareArm(cell.arm, taskById(cell.taskId), cell.repeat + 1, setup)
    let memory
    try {
      memory = prepared.decisions ? await openMemory(prepared.decisions) : {}
    } catch (error) {
      stopped = 'memory_setup_failed' // no agent has started, so nothing is recorded
      process.stderr.write(`memory setup: ${error.message}\n`)
      break
    }
    await journal.start(cell)
    let row
    try {
      row = await runCell(cell, { ...options, prepared, memory, perRunUsd: budget.perRunUsd })
    } catch {
      row = { ...cell, broken: true, costUsd: null }
    }
    budget.charge(row.costUsd)
    stopped = stopReason(row)
    await journal.finish(stopped ? { ...row, stop: stopped } : row)
    if (!stopped) completed += 1
    // After the row is written, so a failed clean-up cannot lose a paid result.
    await memory.close?.().catch(warn('closing the memory'))
  }
  const alreadyDone = cells.length - waiting.length
  return {
    completed,
    alreadyDone,
    left: waiting.length - completed,
    stopped,
    spentUsd: budget.spent(),
  }
}

const warn = (what) => (error) => process.stderr.write(`${what}: ${error.message}\n`)
const say = (value) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)

async function main() {
  const { values } = parseArgs({
    options: {
      split: { type: 'string', default: 'pilot' },
      arms: { type: 'string', default: ARMS.join(',') },
      repeats: { type: 'string', default: '1' },
      seed: { type: 'string', default: '1' },
      setup: { type: 'string', default: 'small' },
      run: { type: 'boolean', default: false },
      model: { type: 'string' },
      out: { type: 'string' },
      'max-usd': { type: 'string' },
      'max-usd-per-run': { type: 'string' },
    },
  })
  const arms = values.arms.split(',')
  const seed = Number(values.seed)
  const { setup } = values
  if (!Object.hasOwn(SETUPS, setup)) throw new Error(`unknown setup: ${setup}`)
  const cells = planCells({ split: values.split, arms, repeats: Number(values.repeats), seed })
  if (!values.run) {
    say({ dryRun: true, setup, split: values.split, arms, runs: cells.length })
    return
  }
  const budget = createBudget({
    totalUsd: Number(values['max-usd']),
    perRunUsd: Number(values['max-usd-per-run']),
  })
  if (!values.model || !values.out) throw new Error('--run needs --model and --out')
  if (!process.env.ANTHROPIC_API_KEY) throw new Error('--run needs ANTHROPIC_API_KEY')
  const { model } = values
  const journal = await openJournal(values.out, budget, model, setup)
  const memory = arms.includes('memory') ? await createMemory() : null
  try {
    const { openMemory } = memory ?? {}
    const outcome = await runCells(cells, { budget, journal, openMemory, setup, model })
    say(outcome)
    process.exitCode = outcome.stopped ? 1 : 0
  } finally {
    await memory?.close().catch(warn('removing the databases'))
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main()
