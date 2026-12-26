// SPDX-License-Identifier: Apache-2.0
// The output file: a `started` line before each run and a result line after it. Starting again with
// the same file skips finished runs and counts everything already spent, including a run that was
// cut off, at the cap it ran under. One file holds one model and one setup. The `started` line is
// written before any money is spent, so a file that cannot be written stops the eval for free.
import { appendFile, readFile } from 'node:fs/promises'

export const cellKey = ({ taskId, arm, repeat }) => `${taskId}/${arm}/${repeat}`

export async function openJournal(path, budget, model, setup = 'small') {
  const text = await readFile(path, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return ''
    throw error
  })
  const lines = text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
  const finished = new Set()
  let open = null // a started line whose result has not come yet; runs go one at a time
  for (const line of lines) {
    if (line.started) {
      if (line.requestedModel !== model) throw new Error('the output file is for another model')
      if ((line.setup ?? 'small') !== setup) throw new Error('the output file is for another setup')
      if (open) budget.charge(open.perRunUsd)
      open = line
    } else {
      budget.charge(line.costUsd ?? open?.perRunUsd)
      open = null
      if (!line.stop) finished.add(cellKey(line))
    }
  }
  if (open) budget.charge(open.perRunUsd)
  const write = (line) => appendFile(path, `${JSON.stringify(line)}\n`)
  const { perRunUsd } = budget
  return {
    isDone: (cell) => finished.has(cellKey(cell)),
    start: (cell) => write({ started: true, ...cell, requestedModel: model, setup, perRunUsd }),
    finish: write,
  }
}
