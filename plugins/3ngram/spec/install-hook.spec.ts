// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  cpSync,
  existsSync,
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

// scripts/install-hook against fakes: `curl` and `uname` are stand-ins on
// PATH, HOME is a fresh directory, and the plugin is a copy whose
// hook-release.json the test may replace. No network is used.

const PLUGIN = fileURLToPath(new URL('..', import.meta.url))
const PINNED = JSON.parse(readFileSync(join(PLUGIN, 'hook-release.json'), 'utf8')) as {
  tag: string
  archives: Record<string, string>
}

type Env = { os?: string; arch?: string; curl?: string; installed?: string; elsewhere?: string }

type Sandbox = { root: string; home: string; bin: string; log: string }

function script(path: string, body: string): void {
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
}

function fakeHook(path: string, reported: string): void {
  mkdirSync(join(path, '..'), { recursive: true })
  script(
    path,
    `[ "$1" = version ] && echo "3ngram-hook ${reported}"; [ "$1" = capabilities ] && echo via-plugin; exit 0`,
  )
}

function sandbox(release?: object): Sandbox {
  const base = mkdtempSync(join(tmpdir(), 'install-hook-'))
  const root = join(base, 'plugin')
  mkdirSync(join(root, 'scripts'), { recursive: true })
  cpSync(join(PLUGIN, 'scripts', 'install-hook'), join(root, 'scripts', 'install-hook'))
  cpSync(join(PLUGIN, 'scripts', 'run-hook'), join(root, 'scripts', 'run-hook'))
  writeFileSync(join(root, 'hook-release.json'), JSON.stringify(release ?? PINNED, null, 2))
  const bin = join(base, 'fakebin')
  mkdirSync(bin)
  const log = join(base, 'curl.log')
  script(join(bin, 'uname'), 'case "$1" in -s) echo "$FAKE_OS" ;; -m) echo "$FAKE_ARCH" ;; esac')
  script(
    join(bin, 'curl'),
    `out=""; url=""
while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift ;; https://*) url="$1" ;; esac; shift; done
echo "$url" >> "${log}"
case "$FAKE_CURL" in
  exit:*) echo "curl: (\${FAKE_CURL#exit:}) what curl itself prints" >&2; printf 000; exit "\${FAKE_CURL#exit:}" ;;
  http:*) printf 'Not Found' > "$out"; printf '%s' "\${FAKE_CURL#http:}" ;;
  file:*) cp "\${FAKE_CURL#file:}" "$out"; printf 200 ;;
  *) printf 'this is not the archive' > "$out"; printf 200 ;;
esac`,
  )
  const home = join(base, 'home')
  mkdirSync(home)
  return { root, home, bin, log }
}

function run(box: Sandbox, args: string[], env: Env = {}, command = 'install-hook') {
  const path = [box.bin, env.elsewhere ? join(box.home, 'elsewhere') : '', '/usr/bin', '/bin']
    .filter(Boolean)
    .join(':')
  if (env.installed) fakeHook(join(box.home, '.local', 'bin', '3ngram-hook'), env.installed)
  if (env.elsewhere) fakeHook(join(box.home, 'elsewhere', '3ngram-hook'), env.elsewhere)
  const out = spawnSync('sh', [join(box.root, 'scripts', command), ...args], {
    env: {
      PATH: path,
      HOME: box.home,
      TMPDIR: join(box.home, '..'),
      FAKE_OS: env.os ?? 'Linux',
      FAKE_ARCH: env.arch ?? 'x86_64',
      FAKE_CURL: env.curl ?? 'corrupt',
    },
    encoding: 'utf8',
  })
  const fields = Object.fromEntries(
    out.stdout
      .split('\n')
      .filter((l) => l.includes('='))
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  )
  return { code: out.status, stdout: out.stdout, stderr: out.stderr, fields }
}

const target = (box: Sandbox) => join(box.home, '.local', 'bin', '3ngram-hook')

function assertNothingInstalled(box: Sandbox, stderr: string): void {
  assert.equal(stderr.trim().split('\n').length, 1, `one line: ${stderr}`)
  assert.match(stderr, /^3ngram setup stopped: .*\. Nothing was installed\.$/m)
  assert.ok(!existsSync(target(box)), 'no binary installed')
  const binDir = join(box.home, '.local', 'bin')
  assert.ok(!existsSync(binDir) || readdirSync(binDir).length === 0, 'nothing left in ~/.local/bin')
}

/** A release whose linux-amd64 archive is a real tarball holding a fake hook. */
function testRelease(tag: string): { release: object; archive: string } {
  const dir = mkdtempSync(join(tmpdir(), 'install-hook-archive-'))
  fakeHook(join(dir, '3ngram-hook'), tag)
  const archive = join(dir, 'archive.tar.gz')
  const tar = spawnSync('tar', ['-czf', archive, '-C', dir, '3ngram-hook'])
  assert.equal(tar.status, 0)
  const digest = createHash('sha256').update(readFileSync(archive)).digest('hex')
  return { release: { tag, archives: { ...PINNED.archives, 'linux-amd64': digest } }, archive }
}

test('a corrupted archive stops setup with one line and installs nothing', () => {
  const box = sandbox()
  const out = run(box, ['install'], { curl: 'corrupt' })
  assert.equal(out.code, 5)
  assert.match(out.stderr, /does not match the pinned digest/)
  assertNothingInstalled(box, out.stderr)
})

test('only the pinned tag archive for this platform is downloaded', () => {
  for (const [os, arch, platform] of [
    ['Darwin', 'arm64', 'darwin-arm64'],
    ['Darwin', 'x86_64', 'darwin-amd64'],
    ['Linux', 'aarch64', 'linux-arm64'],
    ['Linux', 'x86_64', 'linux-amd64'],
  ] as const) {
    const box = sandbox()
    const plan = run(box, ['plan'], { os, arch })
    const url = `https://github.com/B3dmar/3ngram/releases/download/${PINNED.tag}/3ngram-hook-${platform}.tar.gz`
    assert.equal(plan.fields.url, url)
    assert.equal(plan.fields.sha256, PINNED.archives[platform])
    run(box, ['install'], { os, arch, curl: 'corrupt' })
    assert.deepEqual(readFileSync(box.log, 'utf8').trim().split('\n'), [url])
  }
})

test('an archive matching the pinned digest is installed to ~/.local/bin', () => {
  const { release, archive } = testRelease('3ngram-hook-v9.9.9')
  const box = sandbox(release)
  const out = run(box, ['install'], { curl: `file:${archive}` })
  assert.equal(out.code, 0, out.stderr)
  assert.match(
    out.stdout,
    /installed .*\/\.local\/bin\/3ngram-hook \(3ngram-hook-v9\.9\.9\), digest matches/,
  )
  assert.ok(existsSync(target(box)))
  assert.deepEqual(readdirSync(join(box.home, '.local', 'bin')), ['3ngram-hook'])
})

test('Windows, an unknown architecture, no network and a missing archive each stop with one line', () => {
  const cases: [Env, number, RegExp][] = [
    [{ os: 'MINGW64_NT-10.0' }, 3, /unsupported platform \(Windows\)/],
    [{ os: 'FreeBSD' }, 3, /unsupported platform \(FreeBSD\)/],
    [{ arch: 'riscv64' }, 3, /no archive for linux-riscv64/],
    [{ curl: 'exit:6' }, 4, /no network/],
    [{ curl: 'exit:7' }, 4, /no network/],
    [{ curl: 'http:404' }, 3, /no archive at https:\/\//],
    [{ curl: 'http:503' }, 1, /download failed \(HTTP 503 from https:\/\//],
  ]
  for (const [env, code, message] of cases) {
    const box = sandbox()
    const out = run(box, ['install'], env)
    assert.equal(out.code, code, JSON.stringify(env))
    assert.match(out.stderr, message)
    assertNothingInstalled(box, out.stderr)
  }
  const box = sandbox()
  const plan = run(box, ['plan'], { os: 'MINGW64_NT-10.0' })
  assert.equal(plan.code, 3)
  assert.match(plan.stderr, /unsupported platform \(Windows\)/)
})

test('an installed hook is reported, and replaced only when older and asked', () => {
  const cases: [string, string, string][] = [
    ['3ngram-hook-v1.0.0', 'older', 'replace-on-yes'],
    [PINNED.tag, 'same', 'keep'],
    [`${PINNED.tag}-3-gabc1234`, 'source', 'keep'],
    ['3ngram-hook-v1.0.0-200-gabc1234-dirty', 'source', 'keep'],
    ['3ngram-hook-v99.0.0', 'newer', 'keep'],
    ['dev', 'unknown', 'keep'],
  ]
  for (const [reported, state, action] of cases) {
    const box = sandbox()
    const plan = run(box, ['plan'], { installed: reported })
    assert.equal(plan.fields.installed_state, state, reported)
    assert.equal(plan.fields.action, action, reported)
    const plain = run(box, ['install'], {})
    assert.match(plain.stderr, /already exists; setup replaces it only when it is older/)
    if (state !== 'older') {
      assert.match(
        run(box, ['install', '--replace'], {}).stderr,
        /is not older than .*, so it is kept/,
      )
    }
  }
  const { release, archive } = testRelease('3ngram-hook-v9.9.9')
  const box = sandbox(release)
  run(box, ['plan'], { installed: '3ngram-hook-v1.0.0' })
  const replaced = run(box, ['install', '--replace'], { curl: `file:${archive}` })
  assert.equal(replaced.code, 0, replaced.stderr)
  const after = spawnSync(target(box), ['version'], { encoding: 'utf8' })
  assert.match(after.stdout, /3ngram-hook-v9\.9\.9/)
})

test('a hook elsewhere on PATH is reported and never changed', () => {
  const box = sandbox()
  const plan = run(box, ['plan'], { elsewhere: '3ngram-hook-v1.0.0' })
  assert.equal(plan.fields.action, 'keep-elsewhere')
  assert.equal(plan.fields.installed_state, 'older')
  assert.equal(plan.fields.first_on_path, join(box.home, 'elsewhere', '3ngram-hook'))
  assert.equal(plan.fields.bin_dir_on_path, 'no')
  const { release, archive } = testRelease('3ngram-hook-v9.9.9')
  const pinned = sandbox(release)
  const install = run(pinned, ['install'], {
    elsewhere: '3ngram-hook-v1.0.0',
    curl: `file:${archive}`,
  })
  assert.equal(install.code, 6)
  assertNothingInstalled(pinned, install.stderr)
  assert.match(install.stderr, /already installed at .*elsewhere\/3ngram-hook/)
  assert.ok(!existsSync(pinned.log), 'nothing downloaded')
})

test('a ~/.local/bin that cannot be written stops with one line and leaves no file', () => {
  // ~/.local is a file, so ~/.local/bin cannot be created: a failure that a
  // mode bit would not give when the tests run as root.
  const { release, archive } = testRelease('3ngram-hook-v9.9.9')
  const box = sandbox(release)
  writeFileSync(join(box.home, '.local'), 'not a directory')
  const out = run(box, ['install'], { curl: `file:${archive}` })
  assert.equal(out.code, 1)
  assertNothingInstalled(box, out.stderr)
  assert.match(out.stderr, /could not write/)
  assert.deepEqual(readdirSync(box.home), ['.local'], 'nothing else written to HOME')
})

test('plan changes nothing', () => {
  const box = sandbox()
  run(box, ['plan'], {})
  assert.deepEqual(readdirSync(box.home), [])
  assert.ok(!existsSync(box.log), 'no download')
})

test('the pinned release names one tag and a sha256 for each of the four archives', () => {
  assert.match(PINNED.tag, /^3ngram-hook-v\d+\.\d+\.\d+$/)
  assert.deepEqual(Object.keys(PINNED.archives).sort(), [
    'darwin-amd64',
    'darwin-arm64',
    'linux-amd64',
    'linux-arm64',
  ])
  for (const digest of Object.values(PINNED.archives)) assert.match(digest, /^[0-9a-f]{64}$/)
})

test('run-hook falls back to ~/.local/bin/3ngram-hook when none is on PATH', () => {
  const box = sandbox()
  const silent = run(box, ['briefing'], {}, 'run-hook')
  assert.equal(silent.code, 0)
  assert.equal(silent.stdout, '')
  const hook = target(box)
  mkdirSync(join(hook, '..'), { recursive: true })
  script(hook, '[ "$1" = capabilities ] && { echo via-plugin; exit 0; }; echo "ran $*"')
  const ran = run(box, ['briefing'], {}, 'run-hook')
  assert.equal(ran.stdout.trim(), 'ran briefing --via plugin')
})
