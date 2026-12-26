// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

// scripts/project-entry: this repository's key and its entry in the mapping
// file, in the one-entry-per-line form setup writes.

const SCRIPT = fileURLToPath(new URL('../scripts/project-entry', import.meta.url))
const A = '0193f000-0000-7000-8000-a00000000000'
const B = '0193f000-0000-7000-8000-b00000000000'

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' })
}

function setup(origin: string | null, mapping: string | null, xdg = true) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'project-entry-')))
  const home = join(base, 'home')
  const repo = join(base, 'widgets')
  mkdirSync(home)
  mkdirSync(repo)
  git(repo, 'init', '-q')
  if (origin) git(repo, 'remote', 'add', 'origin', origin)
  const config = xdg ? join(base, 'xdg') : join(home, '.config')
  if (mapping !== null) {
    mkdirSync(join(config, '3ngram'), { recursive: true })
    writeFileSync(join(config, '3ngram', 'projects.json'), mapping)
  }
  return { base, home, repo, xdg: xdg ? join(base, 'xdg') : undefined, config }
}

function entry(cwd: string, home: string, xdg?: string) {
  const out = spawnSync('sh', [SCRIPT], {
    cwd,
    env: { PATH: '/usr/bin:/bin', HOME: home, ...(xdg && { XDG_CONFIG_HOME: xdg }) },
    encoding: 'utf8',
  })
  assert.equal(out.status, 0, out.stderr)
  const fields: Record<string, string> = Object.fromEntries(
    out.stdout
      .trim()
      .split('\n')
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  )
  return { fields, stdout: out.stdout }
}

const line = (key: string, account: string, project = 'widgets') =>
  `  "${key}": { "accountId": "${account}", "scope": "work", "project": "${project}" }`
const mapping = (...lines: string[]) => `{\n${lines.join(',\n')}\n}\n`

test('the key is the origin as host/owner/repo, and never carries a credential', () => {
  const forms: [string, string][] = [
    ['https://github.com/example/widgets.git', 'github.com/example/widgets'],
    ['https://user:s3cret@GitHub.com:443/example/widgets.git/', 'github.com/example/widgets'],
    ['git@github.com:example/widgets.git', 'github.com/example/widgets'],
    ['ssh://git@github.com:22/example/widgets', 'github.com/example/widgets'],
  ]
  for (const [origin, key] of forms) {
    const s = setup(origin, null)
    const out = entry(s.repo, s.home, s.xdg)
    assert.equal(out.fields.repo_key, key, origin)
    assert.ok(!out.stdout.includes('s3cret') && !out.stdout.includes('user:'), 'no credential')
  }
  const dropped = setup('https://github.com/example/widgets.git?token=s3cret#x', null)
  assert.equal(
    entry(dropped.repo, dropped.home, dropped.xdg).fields.repo_key,
    'github.com/example/widgets',
  )
  assert.equal(entry(dropped.repo, dropped.home, dropped.xdg).stdout.includes('s3cret'), false)
  // Remotes git cannot use, where part of a password would survive: refused, never shown.
  for (const origin of [
    'https://user:pa/s3cret@github.com/o/r.git',
    'user:s3cret@github.com/o/r',
    // A ? or # in the userinfo would otherwise be cut and read as the host.
    'https://s3cret#x@github.com/o/r',
    'https://u:s3cret?x@github.com/o/r',
  ]) {
    const s = setup(origin, null)
    const out = entry(s.repo, s.home, s.xdg)
    assert.equal(out.fields.error, 'unreadable', origin)
    assert.equal(out.fields.repo_key, undefined, origin)
    assert.equal(out.stdout.includes('s3cret'), false, origin)
  }
})

test('a path origin keeps its absolute path; a relative one is made absolute', () => {
  const file = setup('file:///srv/git/widgets.git', null)
  assert.equal(entry(file.repo, file.home, file.xdg).fields.repo_key, '/srv/git/widgets')
  const rel = setup('../upstream/widgets.git', null)
  mkdirSync(join(rel.base, 'upstream', 'widgets.git'), { recursive: true })
  assert.equal(
    entry(rel.repo, rel.home, rel.xdg).fields.repo_key,
    join(rel.base, 'upstream', 'widgets'),
  )
})

test("without an origin the key is the main checkout's path, from a linked worktree too", () => {
  const s = setup(null, null)
  git(
    s.repo,
    ...['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false'],
    ...['commit', '-q', '--allow-empty', '-m', 'init'],
  )
  git(s.repo, 'worktree', 'add', '-q', join(s.base, 'linked'))
  assert.equal(entry(s.repo, s.home, s.xdg).fields.repo_key, s.repo)
  assert.equal(entry(join(s.base, 'linked'), s.home, s.xdg).fields.repo_key, s.repo)
})

test("prints the repository's entry, matching the key exactly", () => {
  const file = mapping(
    line('github.com/example/widgets-2', B, 'other'),
    line('github.com/example/widgets', A),
  )
  const s = setup('https://github.com/example/widgets.git', file)
  const out = entry(s.repo, s.home, s.xdg)
  assert.equal(out.fields.mapping_file, join(s.config, '3ngram', 'projects.json'))
  assert.deepEqual(
    [out.fields.account_id, out.fields.scope, out.fields.project],
    [A, 'work', 'widgets'],
  )
})

test('reads ~/.config when XDG_CONFIG_HOME is not set', () => {
  const s = setup(
    'https://github.com/example/widgets.git',
    mapping(line('github.com/example/widgets', A)),
    false,
  )
  const out = entry(s.repo, s.home)
  assert.equal(out.fields.mapping_file, join(s.home, '.config', '3ngram', 'projects.json'))
  assert.equal(out.fields.account_id, A)
})

test('no file, or no entry, is entry=none', () => {
  const none = setup('https://github.com/example/widgets.git', null)
  assert.equal(entry(none.repo, none.home, none.xdg).fields.entry, 'none')
  const other = setup(
    'https://github.com/example/widgets.git',
    mapping(line('github.com/example/gadgets', B)),
  )
  const out = entry(other.repo, other.home, other.xdg)
  assert.equal(out.fields.entry, 'none')
  assert.equal(out.fields.account_id, undefined)
})

test('an entry in another form, or held twice, is unreadable, never a guess', () => {
  const spread = `{\n  "github.com/example/widgets": {\n    "accountId": "${A}",\n    "scope": "work",\n    "project": "widgets"\n  }\n}\n`
  const twice = mapping(
    line('github.com/example/widgets', A),
    line('github.com/example/widgets', B),
  )
  // Two entries on one line: never the second entry's fields.
  const shared = mapping(
    `${line('github.com/example/widgets', A)}, ${line('github.com/example/gadgets', A, 'gadgets').trim()}`,
  )
  const extra = mapping(line('github.com/example/widgets', A).replace(' }', ', "note": "x" }'))
  for (const file of [spread, twice, shared, extra]) {
    const s = setup('https://github.com/example/widgets.git', file)
    const out = entry(s.repo, s.home, s.xdg)
    assert.equal(out.fields.error, 'unreadable')
    assert.equal(out.fields.account_id, undefined)
  }
})

test('outside a repository, or without git, it says so', () => {
  const base = mkdtempSync(join(tmpdir(), 'project-entry-'))
  assert.equal(entry(base, base).fields.error, 'not_a_repository')
  const out = spawnSync('/bin/sh', [SCRIPT], {
    cwd: base,
    env: { PATH: join(base, 'empty'), HOME: base },
    encoding: 'utf8',
  })
  assert.match(out.stdout, /^error=no_git$/m)
})
