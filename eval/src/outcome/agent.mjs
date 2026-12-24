// SPDX-License-Identifier: Apache-2.0
// Runs one headless Claude Code agent in a workspace, cut off from the user's own setup.
//
// Flags cannot switch off plugins and hooks a machine's administrator manages: they load in every
// mode, and a memory plugin among them would feed every arm. transcript.mjs reports them as
// `foreign`, and the runner stops on the first one. Run it where nothing is managed.
import { spawn } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { MEMORY_SERVER } from './arms.mjs'

const AGENT_TIMEOUT_MS = 10 * 60_000
/** Limits what one response can cost, since the CLI checks its cap only between responses. */
const MAX_OUTPUT_TOKENS = '8000'
/** File tools only: no shell, no web, so an agent cannot reach outside its workspace. */
export const AGENT_TOOLS = 'Read,Edit,Write,Glob,Grep'

/** The command line. The prompt goes to stdin, since several flags take a variable list. */
export function agentArgs({ model, perRunUsd, mcpConfig, memory }) {
  return [
    '--print',
    '--setting-sources=', // no user, project or local settings
    '--strict-mcp-config', // no MCP server but the one below
    `--mcp-config=${mcpConfig}`,
    '--restricted', // file tools stay inside the workspace
    `--tools=${AGENT_TOOLS}`,
    ...(memory ? [`--allowedTools=mcp__${MEMORY_SERVER}`] : []),
    '--permission-mode=acceptEdits',
    '--permission-prompts=none',
    '--disable-slash-commands',
    '--no-session-persistence',
    '--output-format=stream-json',
    '--include-hook-events', // so the transcript shows a hook that ran
    '--verbose',
    `--model=${model}`,
    `--max-budget-usd=${perRunUsd}`,
  ]
}

/** Only what the agent needs. Its config folder is the caller's empty one, never the user's. */
export function agentEnv(home, env = process.env) {
  const keep = ['PATH', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL']
  const kept = keep.filter((name) => env[name]).map((name) => [name, env[name]])
  return {
    ...Object.fromEntries(kept),
    HOME: home,
    CLAUDE_CONFIG_DIR: home,
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: MAX_OUTPUT_TOKENS,
  }
}

/** Resolves with the raw stream-json output, whatever the exit code; the transcript says the rest. */
export async function runAgent({ prompt, cwd, home, model, perRunUsd, mcpServer }) {
  // A file, not an argument: the server's settings hold a key, and arguments show in a process list.
  const mcpConfig = join(home, 'mcp.json')
  const mcpServers = mcpServer ? { [MEMORY_SERVER]: mcpServer } : {}
  await writeFile(mcpConfig, JSON.stringify({ mcpServers }), { mode: 0o600 })
  const args = agentArgs({ model, perRunUsd, mcpConfig, memory: Boolean(mcpServer) })
  return new Promise((resolve, reject) => {
    const child = spawn('claude', args, {
      cwd,
      env: agentEnv(home),
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    let output = ''
    const timer = setTimeout(() => child.kill('SIGKILL'), AGENT_TIMEOUT_MS)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      output += chunk
    })
    child.stdin.on('error', () => {}) // the agent may exit before it reads the prompt
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', () => {
      clearTimeout(timer)
      resolve(output)
    })
    child.stdin.end(prompt)
  })
}
