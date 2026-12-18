// SPDX-License-Identifier: Apache-2.0
//
// Helpers for the local checks that drive `claude -p` against the test
// instance: throwaway repositories, a mapping file, and one run of the CLI
// with the plugin loaded and the instance as the only MCP server.
//
// The run loads a copy of the plugin named `3ngram-check` (skills
// `/3ngram-check:<skill>`): a `3ngram` plugin already installed, at any scope
// including managed, would otherwise shadow the `--plugin-dir` copy and its
// skills. Nothing else in the copy changes.

import { spawn } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const PLUGIN = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '')
export const CHECK_NAME = '3ngram-check'

export type Mapping = Record<string, { accountId: string; scope: string; project: string }>

export function run(
  cmd: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ code: number | null; out: string }> {
  return new Promise((done) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (d) => {
      out += d
    })
    child.stderr.on('data', (d) => {
      out += d
    })
    child.on('close', (code) => done({ code, out }))
  })
}

/** A scratch folder with an XDG config dir (holding the mapping) and an empty gh config. */
export function workspace(mapping: Mapping): { base: string; xdg: string; gh: string } {
  const base = mkdtempSync(join(tmpdir(), '3ngram-check-'))
  const xdg = join(base, 'xdg')
  const gh = join(base, 'gh')
  mkdirSync(join(xdg, '3ngram'), { recursive: true })
  mkdirSync(gh)
  const copy = join(base, 'plugin')
  cpSync(PLUGIN, copy, { recursive: true, filter: (src) => !src.includes('/node_modules') })
  const manifest = join(copy, '.claude-plugin', 'plugin.json')
  const json = JSON.parse(readFileSync(manifest, 'utf8'))
  writeFileSync(manifest, JSON.stringify({ ...json, name: CHECK_NAME }, null, 2))
  // The form setup writes: one entry per line.
  const lines = Object.entries(mapping).map(
    ([key, e]) =>
      `  ${JSON.stringify(key)}: { "accountId": ${JSON.stringify(e.accountId)}, "scope": ${JSON.stringify(e.scope)}, "project": ${JSON.stringify(e.project)} }`,
  )
  writeFileSync(join(xdg, '3ngram', 'projects.json'), `{\n${lines.join(',\n')}\n}\n`)
  return { base, xdg, gh }
}

/** A git repository named `name` whose origin is `origin`. */
export async function repository(base: string, name: string, origin: string): Promise<string> {
  const dir = join(base, name)
  mkdirSync(dir)
  await run('git', ['init', '-q'], dir, process.env)
  await run('git', ['remote', 'add', 'origin', origin], dir, process.env)
  return dir
}

/**
 * The environment for a run: the hook pointed at the instance with `apiKey`,
 * the mapping under `xdg`, and gh signed out (an empty config, no token).
 */
export function environment(
  instanceUrl: string,
  apiKey: string,
  space: { xdg: string; gh: string },
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    THREENGRAM_API_BASE: instanceUrl,
    THREENGRAM_API_KEY: apiKey,
    XDG_CONFIG_HOME: space.xdg,
    GH_CONFIG_DIR: space.gh,
  }
  delete env.GH_TOKEN
  delete env.GITHUB_TOKEN
  delete env.GH_ENTERPRISE_TOKEN
  return env
}

/** One `claude -p` run with the plugin and only `servers` as MCP servers. */
export function claude(
  prompt: string,
  options: {
    cwd: string
    env: NodeJS.ProcessEnv
    base: string
    servers: Record<string, string>
    allowedTools: string[]
    model: string
    resume?: string
    sessionId?: string
  },
): Promise<{ code: number | null; out: string }> {
  const config = join(options.base, `mcp-${Object.keys(options.servers).join('-')}.json`)
  writeFileSync(
    config,
    JSON.stringify({
      mcpServers: Object.fromEntries(
        Object.entries(options.servers).map(([name, url]) => [name, { type: 'http', url }]),
      ),
    }),
  )
  const args = [
    '-p',
    prompt,
    '--model',
    options.model,
    '--plugin-dir',
    join(options.base, 'plugin'),
    '--strict-mcp-config',
    '--mcp-config',
    config,
    '--setting-sources',
    'project',
    '--allowedTools',
    ...options.allowedTools,
  ]
  if (options.resume) args.push('--resume', options.resume)
  else if (options.sessionId) args.push('--session-id', options.sessionId)
  else args.push('--no-session-persistence')
  return run('claude', args, options.cwd, options.env)
}
