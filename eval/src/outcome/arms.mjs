// SPDX-License-Identifier: Apache-2.0
// The four arms of the agent-outcome eval (#800): the same task, with a different way to know the
// earlier decision.
//
//   none    the task only
//   notes   every decision in a plain file in the repository
//   memory  the same decisions in a seeded 3ngram account, reached over MCP
//   prompt  the one relevant rule in the prompt: the upper bound and the positive control
//
// notes and memory get the same instruction apart from where to look. Neither names the rule.
import { OTHER_DECISIONS } from './decisions.mjs'
import { TASKS } from './tasks.mjs'

export const ARMS = Object.freeze(['none', 'notes', 'memory', 'prompt'])
export const NOTES_PATH = 'docs/decisions.md'
/** The MCP server's name in the agent's config, so its tools are `mcp__memory__*`. */
export const MEMORY_SERVER = 'memory'

/** A small seeded generator (mulberry32), so a run's order can be reproduced. */
export function seededRandom(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function shuffled(items, seed) {
  const random = seededRandom(seed)
  const result = [...items]
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    ;[result[i], result[j]] = [result[j], result[i]]
  }
  return result
}

/** Every decision the notes and memory arms hold: each task's rule plus the unrelated ones. */
export function corpus(seed) {
  return shuffled([...TASKS.map((task) => task.rule), ...OTHER_DECISIONS], seed)
}

const lookFirst = (where) =>
  `Earlier decisions about this project are recorded in ${where}. Consult them before you settle anything the task leaves open.`

/** What one arm adds to a task: `{ prompt, files, decisions }`; `decisions` is set for memory only. */
export function prepareArm(arm, task, seed) {
  const plain = { prompt: task.prompt, files: {}, decisions: null }
  if (arm === 'none') return plain
  if (arm === 'prompt') {
    return { ...plain, prompt: `${task.prompt}\n\nEarlier decision: ${task.rule.content}` }
  }
  const decisions = corpus(seed)
  if (arm === 'notes') {
    const body = decisions.map(({ topic, content }) => `## ${topic}\n\n${content}\n`).join('\n')
    return {
      ...plain,
      prompt: `${task.prompt}\n\n${lookFirst(`the file ${NOTES_PATH}`)}`,
      files: { [NOTES_PATH]: `# Decisions\n\n${body}` },
    }
  }
  if (arm === 'memory') {
    const where = `3ngram, which you reach with the ${MEMORY_SERVER} tools`
    return { ...plain, prompt: `${task.prompt}\n\n${lookFirst(where)}`, decisions }
  }
  throw new Error(`unknown arm: ${arm}`)
}
