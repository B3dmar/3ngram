// SPDX-License-Identifier: Apache-2.0
// Runs one headless Claude Code agent in a workspace, cut off from the machine's own setup.
import { spawn } from 'node:child_process'
import { MEMORY_SERVER } from './arms.mjs'

const AGENT_TIMEOUT_MS = 10 * 60_000
/** File tools only: no shell, no web, so an agent cannot reach outside its workspace. */
export const AGENT_TOOLS = 'Read,Edit,Write,Glob,Grep'

/** The command line. The prompt goes to stdin, since several flags take a variable list. */
export function agentArgs({ model, perRunUsd, mcpServer }) {
  const mcpServers = mcpServer ? { [MEMORY_SERVER]: mcpServer } : {}
  return [
    '--print',
    '--bare', // no user settings, hooks, plugins, memory files or keychain
    '--strict-mcp-config', // no MCP server but the one below
    `--mcp-config=${JSON.stringify({ mcpServers })}`,
    '--restricted', // file tools stay inside the workspace
    `--tools=${AGENT_TOOLS}`,
    ...(mcpServer ? [`--allowedTools=mcp__${MEMORY_SERVER}`] : []),
    '--permission-mode=acceptEdits',
    '--permission-prompts=none',
    '--disable-slash-commands',
    '--no-session-persistence',
    '--output-format=stream-json',
    '--verbose',
    `--model=${model}`,
    `--max-budget-usd=${perRunUsd}`,
  ]
}

/** Only what the agent needs. Its config folder is the caller's empty one, never the user's. */
export function agentEnv(home, env = process.env) {
  const keep = ['PATH', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL']
  const kept = keep.filter((name) => env[name]).map((name) => [name, env[name]])
  return { ...Object.fromEntries(kept), HOME: home, CLAUDE_CONFIG_DIR: home }
}

/** Resolves with the raw stream-json output, whatever the exit code; the transcript says the rest. */
export function runAgent({ prompt, cwd, home, model, perRunUsd, mcpServer, command = 'claude' }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, agentArgs({ model, perRunUsd, mcpServer }), {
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
