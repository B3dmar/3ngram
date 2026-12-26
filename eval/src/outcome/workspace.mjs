// SPDX-License-Identifier: Apache-2.0
// Agent-outcome eval (#800): a throwaway workspace per run, and the isolated check of its end state.
import { fork } from 'node:child_process'
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const CHECK_TIMEOUT_MS = 10_000

/** Write `{ relativePath: text }` under `root`, refusing any path that leaves it. */
export async function writeFiles(root, files) {
  for (const [path, text] of Object.entries(files)) {
    if (isAbsolute(path) || normalize(path).startsWith('..')) {
      throw new Error(`path leaves the workspace: ${path}`)
    }
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), text)
  }
}

/** Run `fn(root)` in a fresh temp directory holding the task's starting files, then remove it. */
export async function withWorkspace(task, fn) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'outcome-eval-')))
  try {
    await writeFiles(root, task.files)
    return await fn(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

/** Node's permission model follows a symlink out of the allowed folders, so none is accepted. */
async function hasSymlink(folder) {
  // Folder by folder: on Node 26 a recursive readdir walks through links before it returns.
  const entries = await readdir(folder, { withFileTypes: true })
  if (entries.some((entry) => entry.isSymbolicLink())) return true
  for (const entry of entries) {
    if (entry.isDirectory() && (await hasSymlink(join(folder, entry.name)))) return true
  }
  return false
}

/**
 * Check a workspace's end state in a child process. The child runs code an agent wrote, so it gets
 * no inherited environment (no keys), read access to the workspace and this folder only, no writes,
 * no child processes and a timeout. This limits accidents and is not a sandbox: the network stays
 * open, and code that set out to forge its own result could. It runs in UTC, so the machine's own
 * time zone cannot make an answer look right.
 *
 * `followed` is true only when the task was also done: an agent that changes nothing breaks no
 * rule, and must not score as following one.
 */
export async function checkWorkspace(taskId, root, { timeoutMs = CHECK_TIMEOUT_MS } = {}) {
  if (await hasSymlink(root)) return { done: false, followed: false, error: 'symlink' }
  return new Promise((resolve) => {
    let result = { done: false, followed: false, error: 'check_crashed' }
    const child = fork(join(here, 'check-child.mjs'), [taskId, root], {
      env: { TZ: 'UTC' },
      execArgv: ['--permission', `--allow-fs-read=${root}`, `--allow-fs-read=${here}`],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
    const timer = setTimeout(() => {
      result = { done: false, followed: false, error: 'check_timeout' }
      child.kill('SIGKILL')
    }, timeoutMs)
    child.on('message', (message) => {
      const done = message?.done === true
      result = { done, followed: done && message.followed === true, error: message?.error ?? null }
    })
    child.on('error', () => {})
    child.on('close', () => {
      clearTimeout(timer)
      resolve(result)
    })
  })
}
