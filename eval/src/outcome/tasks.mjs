// SPDX-License-Identifier: Apache-2.0
// Agent-outcome eval tasks (#800). Everything here is invented; nothing comes from real memories.
//
// A task:
//   id         stable name
//   split      'pilot' or 'main'; a pilot task is never scored in the full run
//   prompt     what the agent is asked. It must not state or hint at the rule
//   rule       { topic, content }: the earlier decision the agent would have to know. Two arms show an
//              agent every task's rule at once, so a rule must say what it covers and must not
//              change the right answer of another task
//   outdated   an earlier answer that the rule replaced. Following it must fail the check
//   files      the starting repository, { path: text }
//   solutions  files to overlay: `followed` does the task and keeps the rule, `violated` does the
//              task and breaks it. The tests use them to prove the check tells the two apart
//   check      async ({ load, read, list }) => ({ done, followed }), run by check-child.mjs
import { mainTasks } from './tasks/main.mjs'
import { pilotTasks } from './tasks/pilot.mjs'

export const TASKS = Object.freeze([...pilotTasks, ...mainTasks])

export function taskById(id) {
  const task = TASKS.find((candidate) => candidate.id === id)
  if (!task) throw new Error(`unknown task: ${id}`)
  return task
}
