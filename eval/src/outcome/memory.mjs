// SPDX-License-Identifier: Apache-2.0
// The memory arm: a fresh 3ngram database per run, seeded through the product's own write path and
// served to the agent by mcp-server.mjs. Needs the built workspace packages and a migrated database
// on this machine, which is only copied: each corpus is stored once in a copy of it, and each run
// gets a copy of that one. Runs that shared a database would share its vector index too, where the
// same texts from earlier runs crowd out this run's.
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const PROTOCOLS = ['postgres:', 'postgresql:'] // the driver reads others, such as socket:, differently
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]']
const SEED_TIMEOUT_MS = 10 * 60_000
const URLS = ['DATABASE_URL', 'DATABASE_URL_UNPOOLED']

/** The runner creates databases, so it refuses any server that is not on this machine. */
export function assertLocalDatabase(env = process.env) {
  for (const name of URLS) {
    if (!env[name]) throw new Error(`the memory arm needs ${name}`)
    // The driver lets a query parameter such as ?host= override the host, so none is accepted.
    if (!URL.canParse(env[name])) throw new Error(`${name} is not a valid URL`) // never quote it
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

/** The same connection settings, pointing at another database on the same server. */
export function withDatabase(env, name) {
  const moved = URLS.map((key) => {
    const url = new URL(env[key])
    url.pathname = `/${name}`
    return [key, url.href]
  })
  return { ...env, ...Object.fromEntries(moved) }
}

/** Stores the decisions from a process of its own, so no connection stays open. Returns the account. */
function seed(decisions, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(here, 'memory-seed.mjs')], {
      env,
      timeout: SEED_TIMEOUT_MS,
    })
    let output = ''
    let problem = ''
    child.stdout.on('data', (chunk) => {
      output += chunk
    })
    child.stderr.on('data', (chunk) => {
      problem += chunk
    })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve(output.trim())
      else reject(new Error(problem.trim() || `seeding ended with code ${code}`))
    })
    child.stdin.on('error', () => {}) // it may stop before it has read everything
    child.stdin.end(JSON.stringify(decisions))
  })
}

/**
 * Returns `openMemory(decisions)` and `close()`. The first gives one run its own database: how to
 * start its MCP server, and a `close()` that drops it. The second drops whatever is left.
 */
export async function createMemory(env = process.env) {
  assertLocalDatabase(env)
  await gatewayFromEnv(env) // fails here when the key is missing, before anything is spent
  const passed = ['PATH', ...URLS, 'LLM_GATEWAY_URL', 'LLM_GATEWAY_API_KEY', 'OUTCOME_FAKE_GATEWAY']
  const childEnv = Object.fromEntries(passed.filter((n) => env[n]).map((n) => [n, env[n]]))
  const { databaseCopies } = await import('../../../packages/db/scripts/database-copies.mjs')
  const databases = databaseCopies(env.DATABASE_URL_UNPOOLED)
  const original = new URL(env.DATABASE_URL_UNPOOLED).pathname.slice(1)
  const stored = new Map() // corpus as text -> { name, userId }

  async function openMemory(decisions) {
    const key = JSON.stringify(decisions)
    if (!stored.has(key)) {
      const name = await databases.copy(original)
      stored.set(key, { name, userId: await seed(decisions, withDatabase(childEnv, name)) })
    }
    const { name, userId } = stored.get(key)
    const copy = await databases.copy(name)
    return {
      mcpServer: {
        command: process.execPath,
        args: [join(here, 'mcp-server.mjs')],
        env: { ...withDatabase(childEnv, copy), OUTCOME_USER_ID: userId },
      },
      close: () => databases.drop(copy),
    }
  }
  return { openMemory, close: () => databases.dropAll() }
}
