// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

// scripts/checkouts: every checkout of the repository, its branch and its
// uncommitted changes, read without changing anything.

const SCRIPT = fileURLToPath(new URL('../scripts/checkouts', import.meta.url))
const IDENTITY = [
  '-c',
  'user.name=t',
  '-c',
  'user.email=t@example.test',
  '-c',
  'commit.gpgsign=false',
]

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' })
}

function checkouts(cwd: string): string[] {
  const out = spawnSync('sh', [SCRIPT], { cwd, encoding: 'utf8' })
  assert.equal(out.status, 0, out.stderr)
  return out.stdout.trim().split('\n')
}

/** The output as `current` and one block of lines per checkout, by path. */
function blocks(lines: string[]): { current: string | undefined; by: Map<string, string[]> } {
  const by = new Map<string, string[]>()
  let path = ''
  for (const line of lines) {
    if (line.startsWith('checkout=')) {
      path = line.slice('checkout='.length)
      by.set(path, [])
    } else if (path) by.get(path)?.push(line)
  }
  return { current: lines[0]?.replace(/^current=/, ''), by }
}

function repository() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'checkouts-')))
  const main = join(base, 'main')
  execFileSync('git', ['init', '-q', '-b', 'feat/export', main])
  git(main, ...IDENTITY, 'commit', '-q', '--allow-empty', '-m', 'init')
  git(main, 'worktree', 'add', '-q', '-b', 'docs/export', join(base, 'docs'))
  git(main, 'worktree', 'add', '-q', '--detach', join(base, 'detached'))
  return { base, main }
}

test('lists each checkout, its branch and its changes, and changes nothing', () => {
  const { base, main } = repository()
  writeFileSync(join(main, 'notes.txt'), 'draft\n')
  writeFileSync(join(base, 'docs', 'export-notes.md'), '# Export\n')
  const state = () =>
    [
      git(main, 'status', '--porcelain'),
      git(main, 'worktree', 'list', '--porcelain'),
      git(main, 'branch', '--list'),
      git(main, 'stash', 'list'),
    ].join('--')
  const before = state()
  const { current, by } = blocks(checkouts(join(base, 'docs')))
  assert.equal(current, join(base, 'docs'))
  assert.deepEqual(
    by,
    new Map([
      [main, ['branch=feat/export', 'change=?? notes.txt']],
      [join(base, 'docs'), ['branch=docs/export', 'change=?? export-notes.md']],
      [join(base, 'detached'), ['branch=(detached)', 'clean']],
    ]),
  )
  assert.equal(state(), before)
})

test('a checkout whose folder is gone is missing, not an error', () => {
  const { base, main } = repository()
  rmSync(join(base, 'detached'), { recursive: true })
  const { by } = blocks(checkouts(main))
  assert.deepEqual(by.get(join(base, 'detached')), ['branch=(detached)', 'missing'])
  assert.deepEqual(by.get(main), ['branch=feat/export', 'clean'])
})

test('a bare repository is bare; its linked checkouts are listed', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'checkouts-')))
  const seed = join(base, 'seed')
  execFileSync('git', ['init', '-q', '-b', 'main', seed])
  git(seed, ...IDENTITY, 'commit', '-q', '--allow-empty', '-m', 'init')
  execFileSync('git', ['clone', '-q', '--bare', seed, join(base, 'bare.git')])
  git(join(base, 'bare.git'), 'worktree', 'add', '-q', join(base, 'work'), 'main')
  const { by } = blocks(checkouts(join(base, 'work')))
  assert.deepEqual(by.get(join(base, 'bare.git')), ['bare'])
  assert.deepEqual(by.get(join(base, 'work')), ['branch=main', 'clean'])
  assert.deepEqual(checkouts(join(base, 'bare.git')), ['error=not_a_repository'])
})

test('outside a repository it says so', () => {
  const base = mkdtempSync(join(tmpdir(), 'checkouts-'))
  assert.deepEqual(checkouts(base), ['error=not_a_repository'])
})
