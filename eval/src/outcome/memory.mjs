// SPDX-License-Identifier: Apache-2.0
// The memory arm: a fresh 3ngram account per run, seeded through the product's own write path and
// served to the agent by mcp-server.mjs. Needs the built workspace packages and a throwaway
// database on this machine; it never writes anywhere else.
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const PROTOCOLS = ['postgres:', 'postgresql:'] // the driver reads others, such as socket:, differently
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]']
const PROJECT = 'harbor'

/** The runner creates accounts, so it refuses any database that is not on this machine. */
export function assertLocalDatabase(env = process.env) {
  for (const name of ['DATABASE_URL', 'DATABASE_URL_UNPOOLED']) {
    if (!env[name]) throw new Error(`the memory arm needs ${name}`)
    // The driver lets a query parameter such as ?host= override the host, so none is accepted.
    const url = new URL(env[name])
    const local = PROTOCOLS.includes(url.protocol) && LOCAL_HOSTS.includes(url.hostname)
    if (!local || url.search !== '') {
      throw new Error(`${name} must point at a throwaway database on this machine`)
    }
  }
}

/** The embedding gateway: the live one, or the offline fake for a free wiring test. */
export async function gatewayFromEnv(env = process.env) {
  const { createFakeGateway, createOpenAIGateway } = await import('@3ngram/llm')
  if (env.OUTCOME_FAKE_GATEWAY === '1') return createFakeGateway()
  if (!env.LLM_GATEWAY_API_KEY) throw new Error('the memory arm needs LLM_GATEWAY_API_KEY')
  const baseUrl = env.LLM_GATEWAY_URL || 'https://api.openai.com/v1'
  return createOpenAIGateway({ baseUrl, apiKey: env.LLM_GATEWAY_API_KEY })
}

/** Returns `openMemory(decisions)`: seeds a new account and says how to start its MCP server. */
export async function createMemory(env = process.env) {
  assertLocalDatabase(env)
  const [{ remember }, { insertUser }, gateway] = await Promise.all([
    import('@3ngram/core'),
    import('@3ngram/db'),
    gatewayFromEnv(env),
  ])
  const passed = ['PATH', 'DATABASE_URL', 'DATABASE_URL_UNPOOLED', 'LLM_GATEWAY_URL']
  const names = [...passed, 'LLM_GATEWAY_API_KEY', 'OUTCOME_FAKE_GATEWAY']
  const serverEnv = Object.fromEntries(names.filter((n) => env[n]).map((n) => [n, env[n]]))
  return async function openMemory(decisions) {
    const { id: userId } = await insertUser(`outcome-${randomUUID()}@eval.local`, 'x')
    for (const { topic, content } of decisions) {
      const input = { memoryType: 'decision', topic, content, project: PROJECT }
      const written = await remember(userId, input, 'system', { gateway })
      // Resolves false when the embedding failed. A memory without one can be missed by search,
      // which would read as the agent not finding the rule.
      if (!(await written.embed.settled)) throw new Error('a seeded memory was not embedded')
    }
    return {
      mcpServer: {
        command: process.execPath,
        args: [join(here, 'mcp-server.mjs')],
        env: { ...serverEnv, OUTCOME_USER_ID: userId },
      },
    }
  }
}
