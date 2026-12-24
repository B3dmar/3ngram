// SPDX-License-Identifier: Apache-2.0
// The output file: a `started` line before each run and a result line after it. Starting again with
// the same file skips finished runs and counts everything already spent, including a run that was
// cut off. The `started` line is written before any money is spent, so a file that cannot be
// written stops the eval for free.
import { appendFile, readFile } from 'node:fs/promises'

export const cellKey = ({ taskId, arm, repeat }) => `${taskId}/${arm}/${repeat}`

export async function openJournal(path, budget) {
  const text = await readFile(path, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return ''
    throw error
  })
  const lines = text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
  const results = lines.filter((line) => !line.started)
  for (const { costUsd } of results) budget.charge(costUsd)
  const cutOff = lines.length - 2 * results.length // each result has its own started line
  for (let i = 0; i < cutOff; i++) budget.charge(null)
  const finished = new Set(results.filter((row) => !row.stop).map(cellKey))
  const write = (line) => appendFile(path, `${JSON.stringify(line)}\n`)
  return {
    isDone: (cell) => finished.has(cellKey(cell)),
    start: (cell) => write({ started: true, ...cell }),
    finish: write,
  }
}
