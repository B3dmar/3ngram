// SPDX-License-Identifier: Apache-2.0
// Reads one agent run's stream-json output: did it look anything up, did the relevant rule come
// back, and what did the run cost. Returns names, counts and flags, never content.
import { MEMORY_SERVER, NOTES_PATH } from './arms.mjs'

const MEMORY_TOOL_PREFIX = `mcp__${MEMORY_SERVER}__`
const MEMORY_READS = ['search', 'briefing', 'get_memories', 'get_facts', 'handoff']
const RULE_PROBE_LENGTH = 60

/** Letters and digits only, so JSON escaping and line numbers inside a result do not matter. */
const bare = (text) => text.toLowerCase().replace(/[^a-z0-9]/g, '')

function parseLines(output) {
  return output.split('\n').flatMap((line) => {
    try {
      return [JSON.parse(line)]
    } catch {
      return []
    }
  })
}

function isLookup(arm, call, resultText) {
  if (arm === 'memory') {
    return MEMORY_READS.some((name) => call.name === MEMORY_TOOL_PREFIX + name)
  }
  if (arm !== 'notes' || !['Read', 'Grep'].includes(call.name)) return false
  return JSON.stringify(call.input).includes(NOTES_PATH) || resultText.includes(NOTES_PATH)
}

/** Plugins and hooks that came from the machine and not from this eval. Names only. */
function foreignSetup(events, init) {
  const plugins = (init?.plugins ?? []).filter((plugin) => plugin.path !== 'builtin')
  const servers = (init?.mcp_servers ?? []).filter((server) => server.name !== MEMORY_SERVER)
  const hooks = events.filter((event) => event.subtype === 'hook_started')
  return [
    ...plugins.map((plugin) => `plugin:${plugin.name}`),
    ...servers.map((server) => `mcp:${server.name}`),
    ...hooks.map((hook) => `hook:${hook.hook_name}`),
  ]
}

/** Token totals. `modelUsage` is also there when a run ends on its cap, where `usage` is zero. */
function tokens(result) {
  const perModel = Object.values(result?.modelUsage ?? {})
  const sum = (...names) =>
    perModel.reduce((total, model) => total + names.reduce((n, key) => n + (model[key] ?? 0), 0), 0)
  if (perModel.length > 0) {
    return {
      inputTokens: sum('inputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens'),
      outputTokens: sum('outputTokens'),
    }
  }
  const usage = result?.usage ?? {}
  const { input_tokens = 0, cache_creation_input_tokens = 0, cache_read_input_tokens = 0 } = usage
  return {
    inputTokens: input_tokens + cache_creation_input_tokens + cache_read_input_tokens,
    outputTokens: usage.output_tokens ?? 0,
  }
}

/** `looked`, `found` and `foundOutdated` are null in the arms that have nothing to look in. */
export function readTranscript(output, { arm, rule, outdated }) {
  const events = parseLines(output)
  const blocks = events.flatMap((event) =>
    Array.isArray(event.message?.content) ? event.message.content : [],
  )
  const calls = blocks.filter((block) => block.type === 'tool_use')
  const results = new Map(
    blocks
      .filter((block) => block.type === 'tool_result')
      .map((block) => [block.tool_use_id, JSON.stringify(block.content ?? '')]),
  )
  const lookups = calls.filter((call) => isLookup(arm, call, results.get(call.id) ?? ''))
  const cameBack = (text) => {
    const probe = bare(text).slice(0, RULE_PROBE_LENGTH)
    return lookups.some((call) => bare(results.get(call.id) ?? '').includes(probe))
  }
  const init = events.find((event) => event.type === 'system' && event.subtype === 'init')
  const result = events.findLast((event) => event.type === 'result')
  const canLook = arm === 'notes' || arm === 'memory'
  return {
    looked: canLook ? lookups.length > 0 : null,
    found: canLook ? cameBack(rule.content) : null,
    foundOutdated: canLook && outdated ? cameBack(outdated) : null,
    lookups: lookups.length,
    toolCalls: calls.length,
    model: init?.model ?? null,
    memoryStatus: init?.mcp_servers?.find((s) => s.name === MEMORY_SERVER)?.status ?? null,
    foreign: foreignSetup(events, init),
    finished: result?.subtype === 'success' && result.is_error !== true,
    // No result at all, or an API error reported as one: the agent never had a fair attempt.
    // Ending on the cap has its own subtype and is a result like any other.
    broken: !result || (result.subtype === 'success' && result.is_error === true),
    costUsd: typeof result?.total_cost_usd === 'number' ? result.total_cost_usd : null,
    ...tokens(result),
  }
}
