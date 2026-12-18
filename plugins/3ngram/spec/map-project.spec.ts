// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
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

// scripts/map-project: setup's writer for this repository's entry in the
// mapping file, which brief and debrief read through project-entry (spec
// #646, criterion 7).

const SCRIPT = fileURLToPath(new URL('../scripts/map-project', import.meta.url))
const ENTRY = fileURLToPath(new URL('../scripts/project-entry', import.meta.url))
const A = '0193f000-0000-7000-8000-a00000000000'
const B = '0193f000-0000-7000-8000-b00000000000'

function space() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'map-project-')))
  const config = join(base, 'config')
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: base, XDG_CONFIG_HOME: config }
  const file = join(config, '3ngram', 'projects.json')
  const repository = (name: string, origin?: string) => {
    const root = join(base, name)
    execFileSync('git', ['init', '-q', root])
    if (origin) execFileSync('git', ['-C', root, 'remote', 'add', 'origin', origin])
    return root
  }
  const run = (script: string, cwd: string, ...args: string[]) => runWith(env, script, cwd, ...args)
  const runWith = (with_: NodeJS.ProcessEnv, script: string, cwd: string, ...args: string[]) => {
    const out = spawnSync('sh', [script, ...args], { cwd, env: with_, encoding: 'utf8' })
    assert.equal(out.status, 0, out.stderr)
    return new Map(
      out.stdout
        .trim()
        .split('\n')
        .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)] as [string, string]),
    )
  }
  return { base, config, env, file, repository, run, runWith }
}

const line = (key: string, account: string, scope: string, project: string) =>
  `"${key}": { "accountId": "${account}", "scope": "${scope}", "project": "${project}" }`

test('plan writes nothing; write creates the file in the form project-entry reads', () => {
  const s = space()
  const widgets = s.repository('widgets', 'git@github.com:example/widgets.git')
  const plan = s.run(SCRIPT, widgets, 'plan', A, 'work', 'widgets')
  assert.equal(plan.get('repo_key'), 'github.com/example/widgets')
  assert.equal(plan.get('entry'), line('github.com/example/widgets', A, 'work', 'widgets'))
  assert.equal(plan.get('action'), 'add')
  assert.equal(plan.has('current_account_id'), false)
  assert.deepEqual(readdirSync(s.base).sort(), ['widgets'])

  assert.equal(s.run(SCRIPT, widgets, 'write', A, 'work', 'widgets').get('action'), 'added')
  assert.equal(
    readFileSync(s.file, 'utf8'),
    `{\n  ${line('github.com/example/widgets', A, 'work', 'widgets')}\n}\n`,
  )
  const read = s.run(ENTRY, widgets)
  assert.equal(read.get('account_id'), A)
  assert.equal(read.get('scope'), 'work')
  assert.equal(read.get('project'), 'widgets')
  assert.deepEqual(readdirSync(join(s.config, '3ngram')), ['projects.json'])
})

test('a second repository is added; a changed entry is updated in place, the rest kept', () => {
  const s = space()
  const widgets = s.repository('widgets', 'https://github.com/example/widgets.git')
  const gadgets = s.repository('gadgets', 'https://github.com/example/gadgets.git')
  s.run(SCRIPT, widgets, 'write', A, 'work', 'widgets')
  assert.equal(s.run(SCRIPT, gadgets, 'write', B, 'home', 'gadgets').get('action'), 'added')
  const two = JSON.parse(readFileSync(s.file, 'utf8'))
  assert.deepEqual(Object.keys(two), ['github.com/example/widgets', 'github.com/example/gadgets'])

  const plan = s.run(SCRIPT, widgets, 'plan', B, 'home', 'widgets')
  assert.equal(plan.get('action'), 'update')
  assert.equal(plan.get('current_account_id'), A)
  assert.equal(plan.get('current_scope'), 'work')
  assert.equal(plan.get('current_project'), 'widgets')
  assert.equal(s.run(SCRIPT, widgets, 'write', B, 'home', 'widgets').get('action'), 'updated')
  assert.equal(
    readFileSync(s.file, 'utf8'),
    [
      '{',
      `  ${line('github.com/example/widgets', B, 'home', 'widgets')},`,
      `  ${line('github.com/example/gadgets', B, 'home', 'gadgets')}`,
      '}',
      '',
    ].join('\n'),
  )
  assert.equal(s.run(ENTRY, gadgets).get('account_id'), B)
})

test('an entry that is there as it is writes nothing', () => {
  const s = space()
  const widgets = s.repository('widgets', 'https://github.com/example/widgets')
  writeFileSync(join(s.base, 'keep'), '')
  mkdirSync(join(s.config, '3ngram'), { recursive: true })
  const handwritten = `{\n\t${line('github.com/example/widgets', A, 'work', 'widgets')}  \n}\n`
  writeFileSync(s.file, handwritten)
  assert.equal(s.run(SCRIPT, widgets, 'write', A, 'work', 'widgets').get('action'), 'same')
  assert.equal(readFileSync(s.file, 'utf8'), handwritten)
})

test('an empty object, on one line, is an empty file', () => {
  const s = space()
  const widgets = s.repository('widgets', 'https://github.com/example/widgets')
  mkdirSync(join(s.config, '3ngram'), { recursive: true })
  writeFileSync(s.file, '{}\n')
  assert.equal(s.run(SCRIPT, widgets, 'write', A, 'work', 'widgets').get('action'), 'added')
  assert.equal(
    readFileSync(s.file, 'utf8'),
    `{\n  ${line('github.com/example/widgets', A, 'work', 'widgets')}\n}\n`,
  )
})

test('a file not in setup form is never rewritten', () => {
  const s = space()
  const widgets = s.repository('widgets', 'https://github.com/example/widgets')
  mkdirSync(join(s.config, '3ngram'), { recursive: true })
  const forms = [
    '{\n  "github.com/example/other": {\n    "accountId": "x", "scope": "a", "project": "b"\n  }\n}\n',
    `{ ${line('github.com/example/other', A, 'work', 'other')} }\n`,
    `{\n  ${line('github.com/example/other', A, 'work', 'other')}\n}\n// note\n`,
    `{\n  ${line('github.com/example/other', A, 'work', 'other')}\n`,
    `{}\n{\n}\n`,
  ]
  for (const form of forms) {
    writeFileSync(s.file, form)
    for (const mode of ['plan', 'write']) {
      assert.equal(s.run(SCRIPT, widgets, mode, A, 'work', 'widgets').get('error'), 'unreadable')
    }
    assert.equal(readFileSync(s.file, 'utf8'), form)
  }
})

test('a link or a folder as the mapping file is refused', () => {
  const s = space()
  const widgets = s.repository('widgets', 'https://github.com/example/widgets')
  mkdirSync(join(s.config, '3ngram'), { recursive: true })
  writeFileSync(join(s.base, 'elsewhere.json'), '{\n}\n')
  symlinkSync(join(s.base, 'elsewhere.json'), s.file)
  assert.equal(s.run(SCRIPT, widgets, 'write', A, 'work', 'widgets').get('error'), 'not_a_file')
  assert.equal(readFileSync(join(s.base, 'elsewhere.json'), 'utf8'), '{\n}\n')
})

test('a write that fails leaves the file as it was and no temporary file', () => {
  const s = space()
  const widgets = s.repository('widgets', 'https://github.com/example/widgets')
  s.run(SCRIPT, widgets, 'write', A, 'work', 'widgets')
  const before = readFileSync(s.file, 'utf8')
  // A move that fails whoever runs it, root included.
  const tools = mkdtempSync(join(tmpdir(), 'map-project-bin-'))
  writeFileSync(join(tools, 'mv'), '#!/bin/sh\nexit 1\n')
  chmodSync(join(tools, 'mv'), 0o755)
  const failing = { ...s.env, PATH: `${tools}:${s.env.PATH}` }
  const out = s.runWith(failing, SCRIPT, widgets, 'write', B, 'home', 'widgets')
  assert.equal(out.get('action'), 'failed')
  assert.equal(readFileSync(s.file, 'utf8'), before)
  assert.deepEqual(readdirSync(join(s.config, '3ngram')), ['projects.json'])
})

test('arguments that are not an account id or that would break the file are refused', () => {
  const s = space()
  const widgets = s.repository('widgets', 'https://github.com/example/widgets')
  for (const args of [
    ['not-a-uuid', 'work', 'widgets'],
    [A.toUpperCase(), 'work', 'widgets'],
    [A, 'wo"rk', 'widgets'],
    [A, 'work', 'wid\\gets'],
    [A, 'work', 'wid\ngets'],
    [A, 'wo$(id)rk', 'widgets'],
    [A, 'work', "wid'gets"],
    [A, 'work; rm', 'widgets'],
    [A, 'work', 'a`b`'],
    [A, '', 'widgets'],
  ]) {
    assert.equal(s.run(SCRIPT, widgets, 'write', ...args).get('error'), 'invalid_argument')
  }
  assert.deepEqual(readdirSync(s.base).sort(), ['widgets'])
  assert.equal(spawnSync('sh', [SCRIPT, 'write', A, 'work']).status, 2)
  assert.equal(s.run(SCRIPT, s.base, 'plan', A, 'work', 'widgets').get('error'), 'not_a_repository')
})
