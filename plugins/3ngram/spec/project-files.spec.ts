// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

// scripts/project-files: the files setup creates in a repository, written
// only where nothing is (spec #646, criterion 6).

const SCRIPT = fileURLToPath(new URL('../scripts/project-files', import.meta.url))

const AGENTS = `# AGENTS.md

## What this repository is
<one paragraph: what it does and who uses it>

## Commands
<install, check, test, run: one line each>

## Rules
<what must never happen here; what needs asking first>

## Workflow
<branching, review and merge in this repository>

## Memory
Decisions, commitments and blockers for this repository live in 3ngram.
Start a session with a briefing; end it with a debrief.
`

const DOCS = `# Docs

What this repository's documentation holds, one line per file.

- [decisions/](decisions/README.md): decisions that shaped the repository, one file each.
`

const DECISIONS = `# Decisions

One file per decision that is expensive to rediscover: what was decided, why, and what was
rejected. Name files \`NNNN-short-title.md\`. Day-to-day decisions live in 3ngram, not here.
`

function files(cwd: string, ...args: string[]): string[] {
  const out = spawnSync('sh', [SCRIPT, ...args], { cwd, encoding: 'utf8' })
  assert.equal(out.status, 0, out.stderr)
  return out.stdout.trim().split('\n')
}

function repository(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'project-files-')))
  execFileSync('git', ['init', '-q', root])
  return root
}

/** Every path under the folder, with its bytes or link target, .git left out. */
function snapshot(root: string, folder = root): Map<string, string> {
  const seen = new Map<string, string>()
  // The entry types come from the listing (no link is followed), so no path is
  // stat'ed and then read: there is no check-then-use window.
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (folder === root && entry.name === '.git') continue
    const path = join(folder, entry.name)
    if (entry.isDirectory()) {
      seen.set(path, 'folder')
      for (const [p, v] of snapshot(root, path)) seen.set(p, v)
    } else if (entry.isSymbolicLink()) seen.set(path, 'link')
    else seen.set(path, readFileSync(path, 'utf8'))
  }
  return seen
}

test('in an empty repository it creates all four, and plan changed nothing', () => {
  const root = repository()
  assert.deepEqual(files(root, 'plan'), [
    `root=${root}`,
    'create=AGENTS.md',
    'create=CLAUDE.md',
    'create=docs/README.md',
    'create=docs/decisions/README.md',
  ])
  assert.equal(snapshot(root).size, 0)
  assert.deepEqual(files(root, 'create'), [
    `root=${root}`,
    'created=AGENTS.md',
    'created=CLAUDE.md',
    'created=docs/README.md',
    'created=docs/decisions/README.md',
  ])
  assert.equal(readFileSync(join(root, 'AGENTS.md'), 'utf8'), AGENTS)
  assert.equal(readFileSync(join(root, 'CLAUDE.md'), 'utf8'), '@AGENTS.md\n')
  assert.equal(readFileSync(join(root, 'docs', 'README.md'), 'utf8'), DOCS)
  assert.equal(readFileSync(join(root, 'docs', 'decisions', 'README.md'), 'utf8'), DECISIONS)
  const before = snapshot(root)
  assert.deepEqual(files(root, 'create').slice(1), [
    'exists=AGENTS.md',
    'exists=CLAUDE.md',
    'exists=docs/README.md',
    'exists=docs/decisions/README.md',
  ])
  assert.deepEqual(snapshot(root), before)
})

test('with AGENTS.md only, it adds the rest and leaves AGENTS.md as it is', () => {
  const root = repository()
  writeFileSync(join(root, 'AGENTS.md'), '# Ours\n')
  assert.deepEqual(files(root, 'create').slice(1), [
    'exists=AGENTS.md',
    'created=CLAUDE.md',
    'created=docs/README.md',
    'created=docs/decisions/README.md',
  ])
  assert.equal(readFileSync(join(root, 'AGENTS.md'), 'utf8'), '# Ours\n')
})

test('with CLAUDE.md only, AGENTS.md is a suggestion and CLAUDE.md is left as it is', () => {
  const root = repository()
  writeFileSync(join(root, 'CLAUDE.md'), 'Our rules.\n')
  assert.deepEqual(files(root, 'create').slice(1), [
    'suggest=AGENTS.md',
    'exists=CLAUDE.md',
    'created=docs/README.md',
    'created=docs/decisions/README.md',
  ])
  assert.equal(readFileSync(join(root, 'CLAUDE.md'), 'utf8'), 'Our rules.\n')
  assert.equal(existsSync(join(root, 'AGENTS.md')), false)
})

test('it writes nothing through a link or beneath a file named like a folder', () => {
  const root = repository()
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'project-files-out-')))
  symlinkSync(join(outside, 'agents.md'), join(root, 'AGENTS.md'))
  symlinkSync(outside, join(root, 'docs'))
  assert.deepEqual(files(root, 'create').slice(1), [
    'exists=AGENTS.md',
    'created=CLAUDE.md',
    'blocked=docs/README.md',
    'blocked=docs/decisions/README.md',
  ])
  assert.deepEqual(readdirSync(outside), [])

  const other = repository()
  writeFileSync(join(other, 'docs'), 'a file\n')
  mkdirSync(join(other, 'nested'))
  assert.deepEqual(files(join(other, 'nested'), 'plan'), [
    `root=${other}`,
    'create=AGENTS.md',
    'create=CLAUDE.md',
    'blocked=docs/README.md',
    'blocked=docs/decisions/README.md',
  ])
})

test('a docs folder that exists gets only what is missing in it', () => {
  const root = repository()
  mkdirSync(join(root, 'docs', 'decisions'), { recursive: true })
  writeFileSync(join(root, 'docs', 'README.md'), '# Our docs\n')
  assert.deepEqual(files(root, 'create').slice(3), [
    'exists=docs/README.md',
    'created=docs/decisions/README.md',
  ])
  assert.equal(readFileSync(join(root, 'docs', 'README.md'), 'utf8'), '# Our docs\n')
})

test('show prints what setup writes; outside a repository it says so', () => {
  const base = mkdtempSync(join(tmpdir(), 'project-files-'))
  assert.equal(files(base, 'show', 'CLAUDE.md').join('\n'), '@AGENTS.md')
  assert.equal(`${files(base, 'show', 'AGENTS.md').join('\n')}\n`, AGENTS)
  assert.deepEqual(files(base, 'plan'), ['error=not_a_repository'])
  assert.equal(spawnSync('sh', [SCRIPT, 'show', 'README.md'], { cwd: base }).status, 2)
  assert.equal(spawnSync('sh', [SCRIPT, 'write'], { cwd: base }).status, 2)
})
