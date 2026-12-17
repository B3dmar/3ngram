// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

// scripts/path-line: the one PATH line setup adds to the shell profile, only
// when ~/.local/bin is not on PATH and the line is not there yet (spec #646,
// criterion 3).

const SCRIPT = fileURLToPath(new URL('../scripts/path-line', import.meta.url))
const LINE = 'export PATH="$HOME/.local/bin:$PATH"'

/** A home folder, and a folder whose `uname` prints the given system. */
function machine(system: 'Darwin' | 'Linux') {
  const home = mkdtempSync(join(tmpdir(), 'path-line-'))
  const tools = mkdtempSync(join(tmpdir(), 'path-line-bin-'))
  writeFileSync(join(tools, 'uname'), `#!/bin/sh\necho ${system}\n`)
  chmodSync(join(tools, 'uname'), 0o755)
  return { home, path: `${tools}:/usr/bin:/bin` }
}

function pathLine(
  m: { home: string; path: string },
  shell: string,
  command: string,
  extra: Record<string, string> = {},
): Map<string, string> {
  const env: Record<string, string> = { HOME: m.home, PATH: m.path, SHELL: shell, ...extra }
  const out = spawnSync('/bin/sh', [SCRIPT, command], { env, encoding: 'utf8' })
  assert.equal(out.status, 0, out.stderr)
  return new Map(
    out.stdout
      .trim()
      .split('\n')
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)] as [string, string]),
  )
}

test('zsh: plan writes nothing; add appends the line once', () => {
  const m = machine('Darwin')
  const plan = pathLine(m, '/bin/zsh', 'plan')
  assert.equal(plan.get('on_path'), 'no')
  assert.equal(plan.get('profile'), join(m.home, '.zshrc'))
  assert.equal(plan.get('line'), LINE)
  assert.equal(plan.get('action'), 'add')
  assert.deepEqual(readdirSync(m.home), [])
  assert.equal(pathLine(m, '/bin/zsh', 'add').get('action'), 'added')
  assert.equal(readFileSync(join(m.home, '.zshrc'), 'utf8'), `${LINE}\n`)
  assert.equal(pathLine(m, '/bin/zsh', 'add').get('action'), 'present')
  assert.equal(readFileSync(join(m.home, '.zshrc'), 'utf8'), `${LINE}\n`)
})

test('a profile with no final newline keeps its last line whole', () => {
  const m = machine('Linux')
  writeFileSync(join(m.home, '.zshrc'), 'alias ll="ls -l"')
  pathLine(m, '/usr/bin/zsh', 'add')
  assert.equal(readFileSync(join(m.home, '.zshrc'), 'utf8'), `alias ll="ls -l"\n${LINE}\n`)
})

test('on PATH already: nothing to add, and add writes nothing', () => {
  const m = machine('Darwin')
  const onPath = { ...m, path: `${m.path}:${join(m.home, '.local', 'bin')}` }
  const out = pathLine(onPath, '/bin/zsh', 'add')
  assert.equal(out.get('on_path'), 'yes')
  assert.equal(out.get('action'), 'none')
  assert.deepEqual(readdirSync(m.home), [])
})

test('bash: ~/.bashrc on Linux; on macOS ~/.bash_profile when it exists, else ~/.profile', () => {
  const linux = machine('Linux')
  assert.equal(pathLine(linux, '/bin/bash', 'plan').get('profile'), join(linux.home, '.bashrc'))

  const mac = machine('Darwin')
  assert.equal(pathLine(mac, '/bin/bash', 'plan').get('profile'), join(mac.home, '.profile'))
  writeFileSync(join(mac.home, '.bash_profile'), '# mine\n')
  assert.equal(pathLine(mac, '/bin/bash', 'add').get('action'), 'added')
  assert.equal(readFileSync(join(mac.home, '.bash_profile'), 'utf8'), `# mine\n${LINE}\n`)
  assert.deepEqual(readdirSync(mac.home), ['.bash_profile'])
})

test('fish: one fish_add_path --path line in config.fish', () => {
  const m = machine('Linux')
  const config = join(m.home, 'config')
  const out = pathLine(m, '/usr/bin/fish', 'add', { XDG_CONFIG_HOME: config })
  assert.equal(out.get('profile'), join(config, 'fish', 'config.fish'))
  assert.equal(out.get('action'), 'added')
  assert.equal(
    readFileSync(join(config, 'fish', 'config.fish'), 'utf8'),
    'fish_add_path --path $HOME/.local/bin\n',
  )
})

test('another shell, or none: the line is printed and nothing is written', () => {
  const m = machine('Linux')
  for (const shell of ['/bin/tcsh', '']) {
    const out = pathLine(m, shell, 'add')
    assert.equal(out.get('action'), 'print')
    assert.equal(out.has('profile'), false)
    assert.equal(out.get('line'), LINE)
  }
  assert.equal(pathLine(m, '', 'plan').get('shell'), 'unknown')
  assert.deepEqual(readdirSync(m.home), [])
})

test('a profile that cannot be written is reported, not hidden', () => {
  const m = machine('Linux')
  mkdirSync(join(m.home, '.zshrc'))
  assert.equal(pathLine(m, '/bin/zsh', 'add').get('action'), 'failed')
})

test('PATH with a trailing slash, HOME with one, and an empty PATH', () => {
  const m = machine('Linux')
  const bin = join(m.home, '.local', 'bin')
  const trailing = { ...m, path: `${m.path}:${bin}/` }
  assert.equal(pathLine(trailing, '/bin/zsh', 'plan').get('on_path'), 'yes')
  const slashHome = { home: `${m.home}/`, path: `${m.path}:${bin}` }
  const out = pathLine(slashHome, '/bin/zsh', 'plan')
  assert.equal(out.get('on_path'), 'yes')
  assert.equal(out.get('bin_dir'), bin)
  const env = { HOME: m.home, PATH: '', SHELL: '/bin/zsh' }
  const empty = spawnSync('/bin/sh', [SCRIPT, 'plan'], { env, encoding: 'utf8' })
  assert.match(empty.stdout, /^on_path=no$/m)
})

test('a line already there is present: for fish, and for bash on macOS in ~/.profile', () => {
  const m = machine('Darwin')
  const config = join(m.home, 'config')
  mkdirSync(join(config, 'fish'), { recursive: true })
  const fish = 'set -g x 1\nfish_add_path --path $HOME/.local/bin\n'
  writeFileSync(join(config, 'fish', 'config.fish'), fish)
  assert.equal(
    pathLine(m, '/usr/bin/fish', 'add', { XDG_CONFIG_HOME: config }).get('action'),
    'present',
  )
  assert.equal(readFileSync(join(config, 'fish', 'config.fish'), 'utf8'), fish)

  assert.equal(pathLine(m, '/bin/bash', 'add').get('action'), 'added')
  assert.equal(readFileSync(join(m.home, '.profile'), 'utf8'), `${LINE}\n`)
  assert.equal(pathLine(m, '/bin/bash', 'add').get('action'), 'present')
})

test('with no HOME it plans and writes nothing', () => {
  const out = spawnSync('/bin/sh', [SCRIPT, 'add'], {
    env: { PATH: '/usr/bin:/bin', SHELL: '/bin/zsh' },
    encoding: 'utf8',
  })
  assert.equal(out.status, 0)
  assert.equal(out.stdout, 'error=no_home\n')
})

test('it takes exactly plan or add', () => {
  for (const args of [[], ['write'], ['plan', 'add']]) {
    assert.equal(spawnSync('/bin/sh', [SCRIPT, ...args]).status, 2)
  }
})
