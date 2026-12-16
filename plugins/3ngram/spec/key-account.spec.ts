// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

// scripts/key-account against a stand-in 3ngram-hook: it prints the account
// the key belongs to and the project, never the key, and says which key wins.

const SCRIPT = fileURLToPath(new URL('../scripts/key-account', import.meta.url))
const ACCOUNT = '0193f000-0000-7000-8000-a00000000000'
const CANARY = '3ng_canary_never_printed'

const LIST_OK = `{"contract":"3ngram-hook.commitments.v1","operation":"list","ok":true,"binary":"3ngram-hook 3ngram-hook-v1.1.1","context":{"fingerprint":"x","apiHost":"127.0.0.1","project":{"name":"widgets","source":"git-remote"},"account":{"id":"${ACCOUNT}","email":"account-a@example.test"},"requested":{"kind":"project","project":"widgets"}},"rows":[]}`
const NO_KEY = `{"contract":"3ngram-hook.commitments.v1","operation":"list","ok":false,"binary":"3ngram-hook 3ngram-hook-v1.1.1","context":{"fingerprint":"x","apiHost":"127.0.0.1","project":{"name":"widgets","source":"git-remote"},"requested":{"kind":"project","project":"widgets"}},"error":{"kind":"no_key","route":"config"}}`
const CONTEXT = `{"contract":"3ngram-hook.commitments.v1","operation":"context","ok":true,"binary":"3ngram-hook 3ngram-hook-v1.1.1","context":{"fingerprint":"x","apiHost":"127.0.0.1","project":{"name":"widgets","source":"git-remote"},"requested":{"kind":"project","project":"widgets"}}}`

type Setup = {
  hook?: 'path' | 'local' | 'none'
  list?: string
  // true: the key; 'blank': only spaces, which the hook ignores.
  envKey?: boolean | 'blank'
  // The file under ~/.config.
  keyFile?: boolean
  // XDG_CONFIG_HOME set, holding no file, an empty file, or the key.
  xdg?: 'none' | 'empty' | 'key'
}

function run(setup: Setup) {
  const base = mkdtempSync(join(tmpdir(), 'key-account-'))
  const home = join(base, 'home')
  const bin = join(base, 'bin')
  mkdirSync(home)
  mkdirSync(bin)
  const hookDir = setup.hook === 'local' ? join(home, '.local', 'bin') : bin
  if ((setup.hook ?? 'path') !== 'none') {
    mkdirSync(hookDir, { recursive: true })
    const hook = join(hookDir, '3ngram-hook')
    writeFileSync(
      hook,
      `#!/bin/sh\ncase "$2" in\n  context) printf '%s\\n' '${CONTEXT}' ;;\n  list) printf '%s\\n' '${setup.list ?? LIST_OK}' ;;\nesac\n`,
    )
    chmodSync(hook, 0o755)
  }
  if (setup.keyFile) {
    mkdirSync(join(home, '.config', '3ngram'), { recursive: true })
    writeFileSync(join(home, '.config', '3ngram', 'api-key'), `${CANARY}\n`, { mode: 0o600 })
  }
  const xdg = join(base, 'xdg')
  if (setup.xdg) mkdirSync(join(xdg, '3ngram'), { recursive: true })
  if (setup.xdg === 'empty' || setup.xdg === 'key') {
    const content = setup.xdg === 'key' ? `${CANARY}\n` : ''
    writeFileSync(join(xdg, '3ngram', 'api-key'), content, { mode: 0o600 })
  }
  const out = spawnSync('sh', [SCRIPT], {
    env: {
      PATH: `${bin}:/usr/bin:/bin`,
      HOME: home,
      ...(setup.envKey && { THREENGRAM_API_KEY: setup.envKey === 'blank' ? '  ' : CANARY }),
      ...(setup.xdg && { XDG_CONFIG_HOME: xdg }),
    },
    encoding: 'utf8',
  })
  const fields = Object.fromEntries(
    out.stdout
      .trim()
      .split('\n')
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  )
  return { ...out, fields, home, xdg }
}

test("prints the key's account and the project, and never the key", () => {
  const setups: Setup[] = [
    { envKey: true },
    { keyFile: true },
    { envKey: true, keyFile: true },
    { xdg: 'key', keyFile: true },
  ]
  for (const setup of setups) {
    const out = run(setup)
    assert.equal(out.status, 0)
    assert.equal(out.fields.account_id, ACCOUNT)
    assert.equal(out.fields.project, 'widgets')
    assert.ok(!`${out.stdout}${out.stderr}`.includes(CANARY), 'the key is never printed')
  }
})

test('says which key the hook uses: the variable wins over the file', () => {
  assert.equal(run({ envKey: true, keyFile: true }).fields.key_source, 'env')
  assert.equal(run({ keyFile: true }).fields.key_source, 'file')
  const none = run({ list: NO_KEY })
  assert.equal(none.fields.key_source, 'none')
  assert.equal(none.fields.error, 'no_key')
  assert.equal(none.fields.account_id, undefined)
  assert.equal(none.fields.key_file, join(none.home, '.config', '3ngram', 'api-key'))
  assert.equal(run({ envKey: 'blank', keyFile: true }).fields.key_source, 'file')
})

test("follows the hook's file order: XDG_CONFIG_HOME first, ~/.config when that one is missing or empty", () => {
  const both = run({ xdg: 'key', keyFile: true })
  assert.equal(both.fields.key_source, 'file')
  assert.equal(both.fields.key_file, join(both.xdg, '3ngram', 'api-key'))
  for (const xdg of ['none', 'empty'] as const) {
    const fallback = run({ xdg, keyFile: true })
    assert.equal(fallback.fields.key_source, 'file', xdg)
    assert.equal(fallback.fields.key_file, join(fallback.home, '.config', '3ngram', 'api-key'), xdg)
  }
  const neither = run({ xdg: 'none', list: NO_KEY })
  assert.equal(neither.fields.key_source, 'none')
  assert.equal(neither.fields.key_file, join(neither.xdg, '3ngram', 'api-key'), 'where to put one')
})

test('finds the hook in ~/.local/bin, and says when there is none', () => {
  assert.equal(run({ hook: 'local', envKey: true }).fields.account_id, ACCOUNT)
  const missing = run({ hook: 'none', envKey: true })
  assert.equal(missing.status, 0)
  assert.equal(missing.fields.error, 'no_hook')
})

test('an unreadable answer is an error, never an account', () => {
  const out = run({ envKey: true, list: 'not json' })
  assert.equal(out.fields.error, 'unreadable')
  assert.equal(out.fields.account_id, undefined)
})
