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
import { asNotes, corpus, SETUPS } from './corpus.mjs'

export const ARMS = Object.freeze(['none', 'notes', 'memory', 'prompt'])
export const NOTES_PATH = 'docs/decisions.md'
/** The MCP server's name in the agent's config, so its tools are `mcp__memory__*`. */
export const MEMORY_SERVER = 'memory'

// Only the folder's name for itself: the large setups hold decisions of many services.
const OWN_FILES = { 'package.json': '{ "name": "harbor", "private": true, "type": "module" }\n' }

const pointer = (where, told) =>
  told
    ? `Earlier decisions about this project are recorded in ${where}. Consult them before you settle anything the task leaves open.`
    : `Earlier decisions about this project are recorded in ${where}.`

/** What one arm adds to a task: `{ prompt, files, decisions }`; `decisions` is set for memory only. */
export function prepareArm(arm, task, seed, setup = 'small') {
  const { large, told } = SETUPS[setup]
  const files = large ? OWN_FILES : {}
  const plain = { prompt: task.prompt, files, decisions: null }
  if (arm === 'none') return plain
  if (arm === 'prompt') {
    return { ...plain, prompt: `${task.prompt}\n\nEarlier decision: ${task.rule.content}` }
  }
  const decisions = corpus(seed, setup)
  if (arm === 'notes') {
    return {
      ...plain,
      prompt: `${task.prompt}\n\n${pointer(`the file ${NOTES_PATH}`, told)}`,
      files: { ...files, [NOTES_PATH]: asNotes(decisions) },
    }
  }
  if (arm === 'memory') {
    const where = `3ngram, which you reach with the ${MEMORY_SERVER} tools`
    return { ...plain, prompt: `${task.prompt}\n\n${pointer(where, told)}`, decisions }
  }
  throw new Error(`unknown arm: ${arm}`)
}
