// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

// scripts/key-file: the folder the user writes the API key into, and the
// hook's own check of the key; neither reads the key (spec #646, criterion 4).

const SCRIPT = fileURLToPath(new URL('../scripts/key-file', import.meta.url))

function keyFile(env: NodeJS.ProcessEnv, command: string): string[] {
  const out = spawnSync('/bin/sh', [SCRIPT, command], { env, encoding: 'utf8' })
  assert.equal(out.status, 0, out.stderr)
  return out.stdout.replace(/\n$/, '').split('\n')
}

test('folder: creates $XDG_CONFIG_HOME/3ngram, private, once', () => {
  const home = mkdtempSync(join(tmpdir(), 'key-file-'))
  const env = { PATH: '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: join(home, 'xdg') }
  const folder = join(home, 'xdg', '3ngram')
  assert.deepEqual(keyFile(env, 'folder'), [`folder=${folder}`, 'action=created'])
  assert.equal(statSync(folder).mode & 0o777, 0o700)
  assert.deepEqual(readdirSync(folder), [])
  assert.deepEqual(keyFile(env, 'folder'), [`folder=${folder}`, 'action=present'])
})

test('folder: ~/.config/3ngram without XDG_CONFIG_HOME; a file in the way fails', () => {
  const home = mkdtempSync(join(tmpdir(), 'key-file-'))
  const env = { PATH: '/usr/bin:/bin', HOME: home }
  assert.deepEqual(keyFile(env, 'folder'), [
    `folder=${join(home, '.config', '3ngram')}`,
    'action=created',
  ])

  const other = mkdtempSync(join(tmpdir(), 'key-file-'))
  mkdirSync(join(other, '.config'))
  writeFileSync(join(other, '.config', '3ngram'), 'not a folder\n')
  assert.equal(keyFile({ PATH: '/usr/bin:/bin', HOME: other }, 'folder')[1], 'action=failed')
})

test('verify: the hook report, and its exit status as a result', () => {
  const home = mkdtempSync(join(tmpdir(), 'key-file-'))
  const env = { PATH: '/usr/bin:/bin', HOME: home }
  assert.deepEqual(keyFile(env, 'verify'), ['result=no_hook'])

  const bin = join(home, '.local', 'bin')
  mkdirSync(bin, { recursive: true })
  const hook = join(bin, '3ngram-hook')
  for (const [code, briefing, result] of [
    [0, '  briefing: 200', 'ok'],
    [1, '', 'no_key'],
    [2, '  briefing: 401', 'rejected'],
    [2, '', 'unreachable'],
    [2, '  briefing: 503', 'failed'],
  ] as const) {
    const lines = ['  API key:  3ng_abcd… (40 chars)', ...(briefing ? [briefing] : [])]
    writeFileSync(
      hook,
      `#!/bin/sh\n[ "$1" = verify ] || exit 9\n${lines.map((l) => `echo "${l}"`).join('\n')}\necho "advice for a terminal" >&2\nexit ${code}\n`,
    )
    chmodSync(hook, 0o755)
    assert.deepEqual(keyFile(env, 'verify'), [...lines, `result=${result}`])
  }
})

test('it takes exactly folder or verify', () => {
  for (const args of [[], ['key'], ['folder', 'verify']]) {
    assert.equal(spawnSync('/bin/sh', [SCRIPT, ...args]).status, 2)
  }
})
