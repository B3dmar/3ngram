// SPDX-License-Identifier: Apache-2.0

// Engine-kit tests for the panel, run locally with `claude plugin test
// plugins/3ngram` (the CLI is not in the lockfile, so CI runs the pure-logic
// specs under spec/ instead; these are review-enforced). Every `$` call the
// plugin makes is answered beneath it here, so a call to anything not
// answered (the network, an MCP server, the file system, the store) would
// fail the test that triggered it; the forbidden nouns are also recorded
// explicitly.

import type { On } from 'claude-code'
import type { Engine, Mounted } from 'claude-code/testing'
import { describe, expect, mock, test } from 'claude-code/testing'
import { hostZone, nextMidnight, stamp } from '../hooks/lib/time.ts'

// shown is a time as the pane draws it at now: in the zone the module runtime
// reports, which is the host's, by the rules spec/view.spec.ts pins.
function shown(ms: number, now: number): string {
  return stamp(ms, { now, zone: hostZone() })
}

const PLUGIN = '3ngram'
const PANE = '3ngram-commitments'
const FP_A = 'aaaaaaaaaaaaaaaa'
const FP_B = 'bbbbbbbbbbbbbbbb'
const TOPIC = 'Ship the commitment panel'
// The row Button of the one commitment listEnvelope lists.
const OPEN_ROW = 'open-00000000-0000-4000-8000-a00000000001'

function context(fingerprint: string) {
  return {
    fingerprint,
    apiHost: 'api.example.test',
    account: { id: 'u1', email: 'owner@example.test' },
    project: { name: 'demo', source: 'git-remote' },
    requested: { kind: 'project', project: 'demo' },
    effective: { kind: 'project', project: 'demo' },
  }
}

function listEnvelope(fingerprint: string, topic = TOPIC): string {
  return JSON.stringify({
    contract: '3ngram-hook.commitments.v1',
    operation: 'list',
    ok: true,
    binary: '3ngram-hook test',
    context: context(fingerprint),
    counts: { openOrWaiting: 1, overdue: 0, returned: 1, changedDuringRead: 0 },
    commitments: [
      {
        memoryId: '00000000-0000-4000-8000-a00000000001',
        commitmentId: '00000000-0000-4000-8000-c00000000001',
        topic,
        status: 'open',
        dueAt: null,
        overdue: false,
        filing: 'project',
        ownership: { value: 'unclear', reason: 'owner_not_exposed' },
      },
    ],
    missing: ['owner', 'sourceSession'],
  })
}

// rowsEnvelope lists open commitments by [memory id suffix, topic], in order.
function rowsEnvelope(fingerprint: string, rows: [string, string][]): string {
  const list = JSON.parse(listEnvelope(fingerprint))
  const [template] = list.commitments
  list.commitments = rows.map(([id, topic]) => ({
    ...template,
    memoryId: `00000000-0000-4000-8000-a0000000000${id}`,
    topic,
  }))
  list.counts = { ...list.counts, openOrWaiting: rows.length, returned: rows.length }
  return JSON.stringify(list)
}

function contextEnvelope(fingerprint: string): string {
  return JSON.stringify({
    contract: '3ngram-hook.commitments.v1',
    operation: 'context',
    ok: true,
    binary: '3ngram-hook test',
    context: context(fingerprint),
  })
}

function errorEnvelope(kind: string, fingerprint: string): string {
  return JSON.stringify({
    contract: '3ngram-hook.commitments.v1',
    operation: 'list',
    ok: false,
    binary: '3ngram-hook test',
    context: context(fingerprint),
    error: { kind, route: 'briefing', status: 401 },
  })
}

type Answer = {
  stdout?: string
  stderr?: string
  throws?: string
  wait?: Promise<void>
  hang?: boolean
}

// fire starts work the test does not await here, without leaving a promise
// floating unhandled.
function fire(work: Promise<unknown>): void {
  work.catch(() => undefined)
}

function showEnvelope(fingerprint: string): string {
  return JSON.stringify({
    contract: '3ngram-hook.commitments.v1',
    operation: 'show',
    ok: true,
    binary: '3ngram-hook test',
    context: context(fingerprint),
    commitment: {
      memoryId: '00000000-0000-4000-8000-a00000000001',
      topic: TOPIC,
      content: 'Full commitment text',
      scope: 'work',
      project: 'demo',
      filing: 'project',
      status: 'active',
      commitmentStatus: 'open',
      current: true,
      tags: [],
      recordedAt: '2026-10-01T00:00:00.000Z',
    },
    source: {
      createdBy: 'user_mcp',
      createdAt: '2026-10-01T00:00:00.000Z',
      session: null,
      sessionReason: 'not_exposed',
    },
    evidence: {
      verdict: 'none_found',
      items: [],
      inspected: { proposals: null, history: null },
      hiddenOutsideSelector: 0,
      unverifiedPartners: 0,
    },
  })
}

// world answers every `$` call the plugin makes, and records the commands it
// runs and anything it must never touch.
function world(
  on: On,
  answer: (argv: string[]) => Answer,
  opts: {
    cwdThrows?: boolean
    surfaces?: string[]
    cwdHold?: { armed: () => boolean; until: Promise<void> }
    cwdOf?: () => Promise<string>
    // Holds the command registration a session.start awaits, while it returns
    // a promise.
    registerHold?: () => Promise<void> | null
  } = {},
) {
  const spawned: string[][] = []
  // Each spawn the plugin ended early (Cancel, the ceiling) by returning it.
  const returned: string[][] = []
  const holds: (() => void)[] = []
  const forbidden: string[] = []
  const statuses: (string | undefined)[] = []
  // The pane ids the plugin opened, one per $.ui.open.
  const opens: string[] = []
  const clock = mock.clock(on, { now: Date.UTC(2026, 9, 7, 12) })
  on('session.start', async (_$, e) => ({ cwd: e.cwd }))
  on('session.end', async () => ({ sessionId: 'test' }) as never)
  on('session.attach', async (_$, e) => ({ clientId: e.clientId }))
  on('session.detach', async (_$, e) => ({ clientId: e.clientId }))
  on('session.surfaces', async () => ({ value: [...(opts.surfaces ?? ['terminal'])] }) as never)
  on('classic.SessionStart', async () => ({}) as never)
  let cwdCalls = 0
  on('session.cwd', async () => {
    if (opts.cwdThrows) throw new Error('cwd unavailable')
    // The first directory read after the test arms the hold waits on it.
    if (opts.cwdHold?.armed() && ++cwdCalls === 1) await opts.cwdHold.until
    return { value: opts.cwdOf ? await opts.cwdOf() : '/repo' }
  })
  on('command.register', async () => {
    const hold = opts.registerHold?.()
    if (hold) await hold
    return { value: undefined } as never
  })
  on('ui.open', async (_$, e) => {
    opens.push(String((e as { id?: string }).id))
    return { value: { isPlaced: true } } as never
  })
  on('ui.status', async (_$, e) => {
    statuses.push((e as { text?: string }).text)
    return { value: undefined } as never
  })
  on('process.spawn', async function* (_$, e) {
    const argv = [...e.argv]
    spawned.push(argv)
    const a = answer(argv)
    if (a.wait) await a.wait
    if (a.throws) throw new Error(a.throws)
    if (a.hang) {
      // A child that never answers. The kit has no timers, so it waits on a
      // hold the test releases; each release lets it write one byte, which is
      // where a stream the plugin returned in the meantime ends.
      try {
        for (;;) {
          await new Promise<void>((resolve) => holds.push(resolve))
          yield { stream: 'stderr' as const, text: ' ' }
        }
      } finally {
        returned.push(argv)
      }
    }
    if (a.stdout) yield { stream: 'stdout' as const, text: a.stdout }
    if (a.stderr) yield { stream: 'stderr' as const, text: a.stderr }
    return { value: { code: a.stdout ? 0 : 1, signal: null } } as never
  })
  for (const noun of [
    'http.fetch',
    'mcp.call',
    'fs.write',
    'store.set',
    'store.delete',
    'env.set',
    'process.run',
  ] as const) {
    on(noun, async () => {
      forbidden.push(noun)
      return { deny: `${noun} is not allowed for the read-only panel` } as never
    })
  }
  return { spawned, returned, holds, forbidden, statuses, opens, clock }
}

function paneProps(bodyColumns = 100) {
  return {
    title: '3ngram commitments',
    isFocused: true,
    bodyColumns,
    placement: 'dock' as const,
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  }
}

// start raises session.start and lets the startup timer run its first read.
async function start($: Engine, clock: { advance: (ms: number) => Promise<void> }) {
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await clock.advance(1)
}

type Pane = Mounted<'terminal' | 'desktop', 'Pane'>

// mountPane draws the pane once per surface; textOf re-reads the drawing as
// it stands now.
async function mountPane(
  $: Engine,
  surface: 'terminal' | 'desktop' = 'terminal',
  columns = 100,
): Promise<Pane> {
  return $.ui.mount({
    plugin: PLUGIN,
    surface,
    component: 'Pane',
    requestId: PANE,
    props: paneProps(columns),
  })
}

async function textOf(ui: Pane): Promise<string> {
  const found = await ui.findAll({})
  return found.map((el) => el.text).join('\n')
}

function isCommitmentsCommand(argv: string[]): boolean {
  return argv[0] === '3ngram-hook' && argv[1] === 'commitments'
}

describe('the read-only data path', () => {
  test('a session start reads the list and draws it on terminal and desktop', async ($, on) => {
    const w = world(on, (argv) =>
      argv[2] === 'list' ? { stdout: listEnvelope(FP_A) } : { stdout: contextEnvelope(FP_A) },
    )
    await start($, w.clock)
    for (const surface of ['terminal', 'desktop'] as const) {
      const text = await textOf(await mountPane($, surface))
      expect(text).toContain(TOPIC)
      expect(text).toContain('3ngram · project demo · any scope')
      expect(text).toContain('project name from the git remote')
      expect(text).toContain('owners not recorded')
      expect(text).not.toContain('owner unclear')
    }
    expect(w.spawned.every(isCommitmentsCommand)).toBe(true)
    expect(w.forbidden).toEqual([])
    expect(w.statuses.at(-1)).toBe('3ngram: 1 open · 0 overdue')
  })

  test('the status line and the command reply never carry a topic', async ($, on) => {
    const w = world(on, () => ({ stdout: listEnvelope(FP_A) }))
    await start($, w.clock)
    const reply = await $.command.run({ command: 'commitments', args: '' } as never)
    await w.clock.advance(1)
    expect(JSON.stringify(reply)).not.toContain(TOPIC)
    for (const status of w.statuses) expect(String(status)).not.toContain(TOPIC)
  })

  test('an auth failure is shown as such, with no rows', async ($, on) => {
    const w = world(on, () => ({ stdout: errorEnvelope('auth', FP_A) }))
    await start($, w.clock)
    const text = await textOf(await mountPane($))
    expect(text).toContain('The 3ngram API key was refused')
    expect(text).not.toContain(TOPIC)
  })

  // The engine's own "not on PATH" wording is pinned by spec/process.spec.ts;
  // the kit sanitizes a test hook's error, so here a failed start reads as
  // a crash. What matters at this level: an error, and no rows.
  test('a spawn that cannot start is an error with no rows', async ($, on) => {
    const w = world(on, () => ({
      throws:
        '3ngram: $.process.spawn(3ngram-hook) failed to start: ENOENT: Executable not found in $PATH',
    }))
    await start($, w.clock)
    const text = await textOf(await mountPane($))
    expect(text).toContain('ERROR')
    expect(text).not.toContain(TOPIC)
  })

  test('a binary without the commitments command is told apart', async ($, on) => {
    const w = world(on, () => ({ stderr: 'unknown command: commitments' }))
    await start($, w.clock)
    expect(await textOf(await mountPane($))).toContain('has no commitments command')
  })

  // No scope starts with "-" (packages/schema), and the allowlist refuses
  // one before anything runs: the binary is not the one to blame.
  test(
    'options the allowlist refuses run nothing and say so',
    { options: { scope: '-work' } },
    async ($, on) => {
      const w = world(on, () => ({ stdout: listEnvelope(FP_A) }))
      await start($, w.clock)
      const text = await textOf(await mountPane($))
      expect(w.spawned).toEqual([])
      expect(text).not.toContain('3ngram-hook answered')
      expect(text).toContain('scope option')
    },
  )
})

describe('include_unscoped without a scope', () => {
  const NOTICE = 'Unscoped records need a scope; showing project records only.'

  test(
    'reads strictly and shows a notice, not an error',
    { options: { include_unscoped: true } },
    async ($, on) => {
      const w = world(on, (argv) =>
        argv[2] === 'list' ? { stdout: listEnvelope(FP_A) } : { stdout: contextEnvelope(FP_A) },
      )
      await start($, w.clock)
      const ui = await mountPane($)
      const text = await textOf(ui)
      expect(text).toContain(NOTICE)
      expect(text).toContain(TOPIC)
      expect(text).not.toContain('ERROR')
      expect(w.spawned.some((a) => a.includes('--include-unscoped'))).toBe(false)
      await ui.press({ key: 'tab-session' })
      await w.clock.advance(1)
      expect(await textOf(ui)).toContain('include_unscoped on, ignored without a scope')
    },
  )
})

describe('rows keep their address', () => {
  test('a long title is drawn whole, cut at the pane edge rather than wrapped', async ($, on) => {
    const long = 'Ship '.repeat(51).trim()
    const w = world(on, (argv) =>
      argv[2] === 'list' ? { stdout: listEnvelope(FP_A, long) } : { stdout: contextEnvelope(FP_A) },
    )
    await start($, w.clock)
    for (const surface of ['terminal', 'desktop'] as const) {
      const ui = await mountPane($, surface)
      const title = (await ui.findAll({ type: 'Text' })).find((el) => el.text === long)
      expect(title?.props.wrap).toBe('truncate-end')
      expect((await ui.find({ key: OPEN_ROW }))?.text).toBe(long)
    }
  })

  // A surface finds a Button again by its key after a redraw, so a key that
  // names a position moves the focus to whichever row lands there next.
  test('a commitment keeps its row key when a refresh reorders the rows', async ($, on) => {
    let reads = 0
    const w = world(on, (argv) => {
      if (argv[2] === 'context') return { stdout: contextEnvelope(FP_A) }
      if (argv[2] === 'show') return { stdout: showEnvelope(FP_A) }
      return ++reads === 1
        ? {
            stdout: rowsEnvelope(FP_A, [
              ['1', 'First'],
              ['2', 'Second'],
            ]),
          }
        : {
            stdout: rowsEnvelope(FP_A, [
              ['2', 'Second'],
              ['1', 'First'],
            ]),
          }
    })
    await start($, w.clock)
    const ui = await mountPane($)
    const keyOf = async (topic: string) =>
      (await ui.findAll({ type: 'Button' })).find((el) => el.text === topic)?.key
    const before = await keyOf('First')
    expect(before).toBeDefined()
    await w.clock.advance(5 * 60_000)
    expect(reads).toBe(2)
    expect(await keyOf('First')).toBe(before)
    await ui.press({ key: String(before) })
    await w.clock.advance(1)
    expect(w.spawned.find((argv) => argv[2] === 'show')?.[3]).toBe(
      '00000000-0000-4000-8000-a00000000001',
    )
  })
})

describe('switching accounts cannot show the previous context', () => {
  test('a key swap is caught by the probe before the read: old rows never show during it', async ($, on) => {
    let release: () => void = () => undefined
    let reads = 0
    // The context the probe sees: the old key until it is swapped.
    let current = FP_A
    const w = world(on, (argv) => {
      if (argv[2] === 'context') return { stdout: contextEnvelope(current) }
      reads++
      if (reads === 1) return { stdout: listEnvelope(FP_A) }
      return {
        wait: new Promise<void>((r) => {
          release = r
        }),
        stdout: listEnvelope(FP_B, 'Read under the new key'),
      }
    })
    await start($, w.clock)
    const ui = await mountPane($)
    expect(await textOf(ui)).toContain(TOPIC)
    current = FP_B
    await w.clock.advance(5 * 60_000)
    // The second read is still running, and the old rows are already gone.
    expect(await textOf(ui)).not.toContain(TOPIC)
    release()
    await w.clock.advance(1)
    expect(await textOf(ui)).toContain('Read under the new key')
  })

  test('rows hide while the pre-refresh probe runs, and return when it confirms', async ($, on) => {
    let release: () => void = () => undefined
    let probes = 0
    const w = world(on, (argv) => {
      if (argv[2] === 'context') {
        // The second probe is the one before the periodic read; the first
        // follows the startup read and answers at once.
        if (++probes !== 2) return { stdout: contextEnvelope(FP_A) }
        return {
          wait: new Promise<void>((r) => {
            release = r
          }),
          stdout: contextEnvelope(FP_A),
        }
      }
      return { stdout: listEnvelope(FP_A) }
    })
    await start($, w.clock)
    const ui = await mountPane($)
    expect(await textOf(ui)).toContain(TOPIC)
    await w.clock.advance(5 * 60_000)
    // The probe is still running: nothing read under the old context shows.
    expect(probes).toBe(2)
    expect(await textOf(ui)).not.toContain(TOPIC)
    release()
    await w.clock.advance(1)
    expect(await textOf(ui)).toContain(TOPIC)
  })

  test('a key rotated during a read that fails without an answer: the probe disagrees, rows clear', async ($, on) => {
    let reads = 0
    let probes = 0
    const w = world(on, (argv) => {
      // The probes after the startup read and before the next one see the old
      // key; it is rotated while that read runs.
      if (argv[2] === 'context') return { stdout: contextEnvelope(++probes <= 2 ? FP_A : FP_B) }
      return ++reads === 1 ? { stdout: listEnvelope(FP_A) } : {}
    })
    await start($, w.clock)
    const ui = await mountPane($)
    expect(await textOf(ui)).toContain(TOPIC)
    await w.clock.advance(5 * 60_000)
    const text = await textOf(ui)
    expect(text).not.toContain(TOPIC)
    expect(text).toContain('could not be confirmed')
  })

  test('the same failure under the same context keeps the rows, marked stale', async ($, on) => {
    let reads = 0
    const w = world(on, (argv) => {
      if (argv[2] === 'list') return ++reads === 1 ? { stdout: listEnvelope(FP_A) } : {}
      return { stdout: contextEnvelope(FP_A) }
    })
    await start($, w.clock)
    await w.clock.advance(5 * 60_000)
    const text = await textOf(await mountPane($))
    expect(text).toContain(TOPIC)
    expect(text).toContain('STALE since')
  })

  test('a reload under another selection draws nothing it held until that selection is confirmed', async ($, on) => {
    // Each selection has its own fingerprint and rows; the selection here
    // changes through the directory, the same selection key a changed scope
    // or include_unscoped changes (the kit loads options once per test).
    let dir = '/repo'
    let block: Promise<void> | null = null
    const w = world(
      on,
      (argv) => {
        const other = argv[argv.indexOf('--cwd') + 1] === '/other'
        const fp = other ? FP_B : FP_A
        if (argv[2] === 'context') return { stdout: contextEnvelope(fp) }
        if (argv[2] === 'show') return { stdout: showEnvelope(fp) }
        return { stdout: listEnvelope(fp, other ? 'Rows of the new selection' : TOPIC) }
      },
      {
        cwdOf: async () => {
          if (block) await block
          return dir
        },
      },
    )
    await start($, w.clock)
    const ui = await mountPane($)
    await ui.press({ key: OPEN_ROW })
    await w.clock.advance(1)
    expect(await textOf(ui)).toContain('Full commitment text')
    // The reload, under another selection: the host keeps the ready rows and
    // the open detail, and startup's directory read is held.
    let release: () => void = () => undefined
    block = new Promise<void>((r) => {
      release = r
    })
    dir = '/other'
    await $.session.start({ cwd: '/other', surface: 'terminal', isInteractive: true })
    await w.clock.advance(1)
    const during = await textOf(ui)
    expect(during).not.toContain(TOPIC)
    expect(during).not.toContain('Full commitment text')
    expect(during).not.toContain('Rows of the new selection')
    // Nor does the status line carry the old selection's counts.
    expect(w.statuses.at(-1) ?? '').not.toContain('open')
    // Verification completes: only the confirmed selection appears.
    block = null
    release()
    await w.clock.advance(1)
    await w.clock.advance(1)
    const after = await textOf(ui)
    expect(after).toContain('Rows of the new selection')
    expect(after).not.toContain(TOPIC)
    expect(after).not.toContain('Full commitment text')
  })

  test('a refresh begun before a reload cannot open the gate the reload closed', async ($, on) => {
    let dir = '/repo'
    let probeHold: Promise<void> | null = null
    let registerHold: Promise<void> | null = null
    let releaseProbe: () => void = () => undefined
    let releaseRegister: () => void = () => undefined
    const w = world(
      on,
      (argv) => {
        const other = argv[argv.indexOf('--cwd') + 1] === '/other'
        const fp = other ? FP_B : FP_A
        if (argv[2] === 'context') {
          const wait = probeHold ?? undefined
          probeHold = null
          return { wait, stdout: contextEnvelope(fp) }
        }
        return { stdout: listEnvelope(fp, other ? 'Rows of the new selection' : TOPIC) }
      },
      { cwdOf: async () => dir, registerHold: () => registerHold },
    )
    await start($, w.clock)
    const ui = await mountPane($)
    expect(await textOf(ui)).toContain(TOPIC)
    // A refresh under the old selection waits on its pre-read probe.
    probeHold = new Promise<void>((r) => {
      releaseProbe = r
    })
    fire(ui.press({ key: 'refresh' }))
    await w.clock.advance(1)
    // The reload under another selection closes the gate, then waits on its
    // command registration, before startup has compared anything.
    registerHold = new Promise<void>((r) => {
      releaseRegister = r
    })
    dir = '/other'
    const reloading = $.session.start({ cwd: '/other', surface: 'terminal', isInteractive: true })
    await w.clock.advance(1)
    // The old refresh now confirms the old selection against itself: that
    // must not open the gate the reload closed.
    releaseProbe()
    await w.clock.advance(1)
    await w.clock.advance(1)
    const during = await textOf(ui)
    expect(during).not.toContain(TOPIC)
    expect(w.statuses.at(-1) ?? '').not.toContain('open')
    registerHold = null
    releaseRegister()
    await reloading
    await w.clock.advance(1)
    await w.clock.advance(1)
    const after = await textOf(ui)
    expect(after).toContain('Rows of the new selection')
    expect(after).not.toContain(TOPIC)
  })

  test('a reload under the same selection draws nothing it held until the probe confirms the key', async ($, on) => {
    // The key the hook reads: rotated between the two session starts, so the
    // rows and detail the host kept were read under another account.
    let current = FP_A
    let armed = false
    let cwdCalls = 0
    let release: () => void = () => undefined
    const until = new Promise<void>((r) => {
      release = r
    })
    const w = world(
      on,
      (argv) => {
        if (argv[2] === 'context') return { stdout: contextEnvelope(current) }
        if (argv[2] === 'show') return { stdout: showEnvelope(current) }
        return {
          stdout: listEnvelope(current, current === FP_A ? TOPIC : 'Read under the new key'),
        }
      },
      {
        // After the reload, startup reads the directory first and its
        // refresh second; the refresh's read is held.
        cwdOf: async () => {
          if (armed && ++cwdCalls === 2) await until
          return '/repo'
        },
      },
    )
    await start($, w.clock)
    const ui = await mountPane($)
    await ui.press({ key: OPEN_ROW })
    await w.clock.advance(1)
    expect(await textOf(ui)).toContain('Full commitment text')
    current = FP_B
    armed = true
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    await w.clock.advance(1)
    await w.clock.advance(1)
    const during = await textOf(ui)
    expect(cwdCalls).toBe(2)
    expect(during).not.toContain(TOPIC)
    expect(during).not.toContain('Full commitment text')
    expect(w.statuses.at(-1) ?? '').not.toContain('open')
    release()
    await w.clock.advance(1)
    await w.clock.advance(1)
    const after = await textOf(ui)
    expect(after).toContain('Read under the new key')
    expect(after).not.toContain(TOPIC)
    expect(after).not.toContain('Full commitment text')
  })

  test('a reload whose refresh fails before its probe still opens the pane on the failure', async ($, on) => {
    let armed = false
    let cwdCalls = 0
    const w = world(
      on,
      (argv) =>
        argv[2] === 'list' ? { stdout: listEnvelope(FP_A) } : { stdout: contextEnvelope(FP_A) },
      {
        // After the reload only startup's directory read answers.
        cwdOf: async () => {
          if (armed && ++cwdCalls >= 2) throw new Error('cwd unavailable')
          return '/repo'
        },
      },
    )
    await start($, w.clock)
    const ui = await mountPane($)
    expect(await textOf(ui)).toContain(TOPIC)
    armed = true
    await start($, w.clock)
    await w.clock.advance(1)
    const text = await textOf(ui)
    expect(text).not.toContain(TOPIC)
    expect(text).toContain('ERROR')
    // Opening the gate republishes the status line, which the failure
    // dispatched while it was closed had left at loading.
    expect(w.statuses.at(-1)).toBe('3ngram: unavailable')
  })

  test("an older startup's probe answering first cannot open a newer reload's pane", async ($, on) => {
    // The key the hook reads. Each probe answers the key it started under.
    let current = FP_A
    let hangList = false
    let holdProbes = false
    const probeHolds: (() => void)[] = []
    let cwdBlock: Promise<void> | null = null
    const w = world(
      on,
      (argv) => {
        if (argv[2] === 'context') {
          const stdout = contextEnvelope(current)
          if (!holdProbes) return { stdout }
          return { wait: new Promise<void>((r) => probeHolds.push(r)), stdout }
        }
        if (hangList) return { hang: true }
        return {
          stdout: listEnvelope(current, current === FP_A ? TOPIC : 'Read under the new key'),
        }
      },
      {
        cwdOf: async () => {
          if (cwdBlock) await cwdBlock
          return '/repo'
        },
      },
    )
    await start($, w.clock)
    const ui = await mountPane($)
    expect(await textOf(ui)).toContain(TOPIC)
    // The first reload lands while a refresh reads: it counts the read as
    // cancelled, so the rows it kept wait for a verification, and that
    // startup's probe runs under the old key.
    hangList = true
    fire(ui.press({ key: 'refresh' }))
    await w.clock.advance(1)
    const mark = w.statuses.length
    holdProbes = true
    await start($, w.clock)
    expect(probeHolds.length).toBe(1)
    // The key rotates and a second reload lands with that probe still out:
    // its startup finds the same verification pending and probes again.
    current = FP_B
    await start($, w.clock)
    expect(probeHolds.length).toBe(2)
    // The older probe answers first and keeps the old rows as stale under
    // the old key; that startup, stopped by the second reload, reads nothing
    // more. Nothing else settles the state before the newer probe answers,
    // which the reducer then ignores, and the refresh the newer startup goes
    // on to is held at its directory read.
    let releaseCwd: () => void = () => undefined
    cwdBlock = new Promise<void>((r) => {
      releaseCwd = r
    })
    probeHolds[0]?.()
    await w.clock.advance(1)
    probeHolds[1]?.()
    await w.clock.advance(1)
    const during = await textOf(ui)
    expect(during).not.toContain(TOPIC)
    expect(during).not.toContain('STALE')
    expect(w.statuses.slice(mark).some((s) => (s ?? '').includes('open'))).toBe(false)
    // Everything is released: the refresh clears the old rows against the
    // new key, and only the new selection's rows draw.
    holdProbes = false
    hangList = false
    cwdBlock = null
    releaseCwd()
    for (const release of w.holds.splice(0)) release()
    await w.clock.advance(1)
    await w.clock.advance(1)
    const after = await textOf(ui)
    expect(after).toContain('Read under the new key')
    expect(after).not.toContain(TOPIC)
    expect(w.statuses.at(-1)).toBe('3ngram: 1 open · 0 overdue')
  })

  test('a key rotated while a list read runs never shows that read', async ($, on) => {
    let current = FP_A
    let release: () => void = () => undefined
    let reads = 0
    const w = world(on, (argv) => {
      if (argv[2] === 'context') return { stdout: contextEnvelope(current) }
      reads++
      if (reads === 1) return { stdout: listEnvelope(FP_A) }
      if (reads === 2)
        return {
          wait: new Promise<void>((r) => {
            release = r
          }),
          stdout: listEnvelope(FP_A, 'Read under the old key'),
        }
      return { stdout: listEnvelope(FP_B, 'Read under the new key') }
    })
    await start($, w.clock)
    const ui = await mountPane($)
    fire(ui.press({ key: 'refresh' }))
    await w.clock.advance(1)
    // The probe before the read confirmed the old key; it is rotated now,
    // while the read still runs under it.
    current = FP_B
    release()
    await w.clock.advance(1)
    await w.clock.advance(1)
    const text = await textOf(ui)
    expect(text).not.toContain('Read under the old key')
    expect(text).toContain('Read under the new key')
  })

  test('a key rotated while a detail read runs never shows that detail', async ($, on) => {
    let current = FP_A
    let release: () => void = () => undefined
    const w = world(on, (argv) => {
      if (argv[2] === 'context') return { stdout: contextEnvelope(current) }
      if (argv[2] === 'show')
        return {
          wait: new Promise<void>((r) => {
            release = r
          }),
          stdout: showEnvelope(FP_A),
        }
      return { stdout: listEnvelope(current) }
    })
    await start($, w.clock)
    const ui = await mountPane($)
    fire(ui.press({ key: OPEN_ROW }))
    await w.clock.advance(1)
    current = FP_B
    release()
    await w.clock.advance(1)
    await w.clock.advance(1)
    const text = await textOf(ui)
    expect(text).not.toContain('Full commitment text')
    // The list was read again under the new context.
    expect(w.spawned.filter((argv) => argv[2] === 'list').length).toBe(2)
  })

  test('a refresh stopped while it reads the directory writes nothing afterwards', async ($, on) => {
    let unblock: () => void = () => undefined
    const until = new Promise<void>((r) => {
      unblock = r
    })
    // The periodic refresh's directory read is held: the hold is armed after
    // the startup reads.
    let armed = false
    const w = world(
      on,
      (argv) =>
        argv[2] === 'list' ? { stdout: listEnvelope(FP_A) } : { stdout: contextEnvelope(FP_A) },
      { cwdHold: { armed: () => armed, until } },
    )
    await start($, w.clock)
    armed = true
    await w.clock.advance(5 * 60_000)
    // /clear while that refresh waits: it is stopped, and the fresh read after
    // the reset fills the panel.
    await $.session.end({ reason: 'clear' } as never)
    await $.classic.SessionStart({ source: 'clear' } as never)
    await w.clock.advance(1)
    await w.clock.advance(1)
    const ui = await mountPane($)
    expect(await textOf(ui)).toContain(TOPIC)
    // The stopped refresh resumes; it must not hide the fresh rows.
    unblock()
    await w.clock.advance(1)
    expect(await textOf(ui)).toContain(TOPIC)
  })

  test('a probe that cannot answer after a read does not loop', async ($, on) => {
    let probes = 0
    const w = world(on, (argv) =>
      argv[2] === 'context'
        ? ++probes === 1
          ? { stdout: contextEnvelope(FP_A) }
          : {}
        : { stdout: listEnvelope(FP_A) },
    )
    await start($, w.clock)
    const lists = () => w.spawned.filter((argv) => argv[2] === 'list').length
    await w.clock.advance(5 * 60_000)
    await w.clock.advance(1)
    await w.clock.advance(1)
    // The periodic read ran once; the unanswered probe after it re-ran
    // nothing, and the rows did not survive it.
    expect(lists()).toBe(2)
    expect(await textOf(await mountPane($))).not.toContain(TOPIC)
  })

  test('an error envelope from another fingerprint clears the rows with no extra probe', async ($, on) => {
    let reads = 0
    const w = world(on, (argv) =>
      argv[2] === 'list'
        ? { stdout: ++reads === 1 ? listEnvelope(FP_A) : errorEnvelope('unavailable', FP_B) }
        : { stdout: contextEnvelope(FP_A) },
    )
    await start($, w.clock)
    await w.clock.advance(5 * 60_000)
    expect(await textOf(await mountPane($))).not.toContain(TOPIC)
    // One probe after the first read and one before the second; none after
    // the second, since the envelope named its own context.
    expect(w.spawned.filter((argv) => argv[2] === 'context').length).toBe(2)
  })
})

describe('cancellation and lifecycle', () => {
  test('cancel stops the read; a key change meanwhile clears the rows', async ($, on) => {
    let release: () => void = () => undefined
    let reads = 0
    let probes = 0
    const w = world(on, (argv) => {
      // Old key for the probes after the startup read and before the next
      // read; rotated while that read runs.
      if (argv[2] === 'context') return { stdout: contextEnvelope(++probes <= 2 ? FP_A : FP_B) }
      reads++
      if (reads === 1) return { stdout: listEnvelope(FP_A) }
      return {
        wait: new Promise<void>((r) => {
          release = r
        }),
        stdout: listEnvelope(FP_A),
      }
    })
    await start($, w.clock)
    const ui = await mountPane($)
    fire(ui.press({ key: 'refresh' }))
    await w.clock.advance(1)
    // The pre-read probe confirmed the context, so the rows show while it runs.
    expect(await textOf(ui)).toContain(TOPIC)
    await ui.press({ key: 'cancel' })
    release()
    await w.clock.advance(1)
    const text = await textOf(ui)
    expect(text).not.toContain(TOPIC)
    expect(text).toContain('The refresh was cancelled.')
    expect(text).toContain('could not be confirmed')
  })

  test('cancel under the same context keeps the rows, marked stale', async ($, on) => {
    let release: () => void = () => undefined
    let reads = 0
    const w = world(on, (argv) => {
      if (argv[2] === 'context') return { stdout: contextEnvelope(FP_A) }
      reads++
      if (reads === 1) return { stdout: listEnvelope(FP_A) }
      return {
        wait: new Promise<void>((r) => {
          release = r
        }),
        stdout: listEnvelope(FP_A),
      }
    })
    await start($, w.clock)
    const ui = await mountPane($)
    fire(ui.press({ key: 'refresh' }))
    await w.clock.advance(1)
    await ui.press({ key: 'cancel' })
    release()
    await w.clock.advance(1)
    const text = await textOf(ui)
    expect(text).toContain(TOPIC)
    expect(text).toContain('STALE since')
  })

  test('a read that hangs is ended at the ceiling and shown as a timeout', async ($, on) => {
    const w = world(on, () => ({ hang: true }))
    await start($, w.clock)
    await w.clock.advance(13_000)
    for (const release of w.holds.splice(0)) release()
    await w.clock.advance(1)
    expect(await textOf(await mountPane($))).toContain('The read timed out.')
    expect(w.returned.length).toBe(1)
  })

  test('a refresh asked for during a read runs once that read ends', async ($, on) => {
    let release: () => void = () => undefined
    let reads = 0
    const w = world(on, (argv) => {
      if (argv[2] === 'context') return { stdout: contextEnvelope(FP_A) }
      reads++
      if (reads === 1)
        return {
          wait: new Promise<void>((r) => {
            release = r
          }),
          stdout: listEnvelope(FP_A),
        }
      return { stdout: listEnvelope(FP_A, 'The queued read') }
    })
    await start($, w.clock)
    const ui = await mountPane($)
    fire(ui.press({ key: 'refresh' }))
    release()
    await w.clock.advance(1)
    expect(await textOf(ui)).toContain('The queued read')
  })

  test('an open detail hides with the rows when a read fails, until the context is confirmed', async ($, on) => {
    let reads = 0
    let release: () => void = () => undefined
    const w = world(on, (argv) => {
      if (argv[2] === 'context') return { stdout: contextEnvelope(FP_A) }
      if (argv[2] === 'show') return { stdout: showEnvelope(FP_A) }
      reads++
      if (reads === 1) return { stdout: listEnvelope(FP_A) }
      return {
        wait: new Promise<void>((r) => {
          release = r
        }),
      }
    })
    await start($, w.clock)
    const ui = await mountPane($)
    await ui.press({ key: OPEN_ROW })
    expect(await textOf(ui)).toContain('Full commitment text')
    fire(ui.press({ key: 'back' }).then(() => ui.press({ key: OPEN_ROW })))
    await w.clock.advance(5 * 60_000)
    release()
    await w.clock.advance(1)
    // The read failed without an answer and the probe confirmed the context:
    // the detail returns, marked stale, as the rows would.
    const text = await textOf(ui)
    expect(text).toContain('Full commitment text')
    expect(text).toContain('STALE since')
  })

  // A failure without an envelope (here, output that is not one) keeps the
  // open detail hidden while the probe checks the context, then shows it with
  // the list's stale line, or clears it with the rows.
  for (const [probed, kept] of [
    [FP_A, true],
    [FP_B, false],
  ] as const) {
    test(`an open detail a failed read hid ${kept ? 'returns stale' : 'is cleared'} when the probe ${kept ? 'confirms' : 'disagrees'}`, async ($, on) => {
      let reads = 0
      let failed = false
      let releaseProbe: () => void = () => undefined
      const w = world(on, (argv) => {
        if (argv[2] === 'show') return { stdout: showEnvelope(FP_A) }
        if (argv[2] === 'context') {
          if (!failed) return { stdout: contextEnvelope(FP_A) }
          // The probe that settles the failed read waits.
          failed = false
          const wait = new Promise<void>((r) => {
            releaseProbe = r
          })
          return { wait, stdout: contextEnvelope(probed) }
        }
        if (++reads === 1) return { stdout: listEnvelope(FP_A) }
        failed = true
        return { stdout: 'not an envelope' }
      })
      await start($, w.clock)
      const ui = await mountPane($)
      await ui.press({ key: OPEN_ROW })
      await w.clock.advance(1)
      expect(await textOf(ui)).toContain('Full commitment text')
      await w.clock.advance(5 * 60_000)
      // While the probe runs, neither the detail nor the rows show.
      const during = await textOf(ui)
      expect(during).not.toContain('Full commitment text')
      expect(during).not.toContain(TOPIC)
      releaseProbe()
      await w.clock.advance(1)
      const after = await textOf(ui)
      if (kept) {
        expect(after).toContain('Full commitment text')
        expect(after).toContain(`STALE since ${shown(Date.UTC(2026, 9, 7, 12, 5), w.clock.now())}`)
      } else {
        expect(after).not.toContain('Full commitment text')
        expect(after).not.toContain(TOPIC)
        expect(after).toContain('could not be confirmed')
      }
    })
  }

  test('/clear reads again once the state is reset, not before', async ($, on) => {
    const w = world(on, () => ({ stdout: listEnvelope(FP_A) }))
    await start($, w.clock)
    const lists = () => w.spawned.filter((argv) => argv[2] === 'list').length
    const before = lists()
    // session.end comes before core resets $.state: a read started here
    // would be erased by the reset, so none starts.
    await $.session.end({ reason: 'clear' } as never)
    await w.clock.advance(1)
    expect(lists()).toBe(before)
    // classic.SessionStart fires after the reset; the fresh read starts there.
    await $.classic.SessionStart({ source: 'clear' } as never)
    await w.clock.advance(1)
    expect(lists()).toBe(before + 1)
    expect(await textOf(await mountPane($))).toContain(TOPIC)
  })

  test('a resume at launch reads once, not twice', async ($, on) => {
    const w = world(on, () => ({ stdout: listEnvelope(FP_A) }))
    await start($, w.clock)
    const before = w.spawned.length
    // No session.end came before it: this is --resume at launch, whose state
    // is fresh, and the startup read already covers it.
    await $.classic.SessionStart({ source: 'resume' } as never)
    await w.clock.advance(1)
    expect(w.spawned.length).toBe(before)
  })

  test('/branch (source fork) reads again; startup and compaction do not', async ($, on) => {
    const w = world(on, () => ({ stdout: listEnvelope(FP_A) }))
    await start($, w.clock)
    const lists = () => w.spawned.filter((argv) => argv[2] === 'list').length
    const before = lists()
    await $.classic.SessionStart({ source: 'compact' } as never)
    await $.classic.SessionStart({ source: 'startup' } as never)
    await w.clock.advance(1)
    expect(lists()).toBe(before)
    await $.classic.SessionStart({ source: 'fork' } as never)
    await w.clock.advance(1)
    expect(lists()).toBe(before + 1)
  })

  test('the last client detaching stops the background reads', async ($, on) => {
    const roster: string[] = []
    const w = world(
      on,
      (argv) =>
        argv[2] === 'list' ? { stdout: listEnvelope(FP_A) } : { stdout: contextEnvelope(FP_A) },
      { surfaces: roster },
    )
    await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
    roster.push('mobile')
    await $.session.attach({ surface: 'mobile', clientId: 'mobile:default' })
    await w.clock.advance(1)
    const lists = () => w.spawned.filter((argv) => argv[2] === 'list').length
    expect(lists()).toBe(1)
    const ui = await mountPane($)
    roster.length = 0
    await $.session.detach({ surface: 'mobile', clientId: 'mobile:default', reason: 'detach' })
    // Past midnight: no read, and the midnight redraw ended with them.
    const read = Date.UTC(2026, 9, 7, 12)
    await w.clock.set(nextMidnight({ now: read, zone: hostZone() }))
    expect(lists()).toBe(1)
    expect(await textOf(ui)).toContain(`Updated ${shown(read, read)}`)
    // A later client arms them again.
    roster.push('mobile')
    await $.session.attach({ surface: 'mobile', clientId: 'mobile:second' })
    await w.clock.advance(1)
    expect(lists()).toBe(2)
  })

  // #269: a startup whose timer has fired holds no refresh token while it
  // settles what the host kept, so stopping the reads could not reach it.
  test('the last client detaching while startup settles starts no read', async ($, on) => {
    const roster: string[] = []
    let armed = false
    let unblock: () => void = () => undefined
    const until = new Promise<void>((r) => {
      unblock = r
    })
    const w = world(
      on,
      (argv) =>
        argv[2] === 'list' ? { stdout: listEnvelope(FP_A) } : { stdout: contextEnvelope(FP_A) },
      { surfaces: roster, cwdHold: { armed: () => armed, until } },
    )
    await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
    roster.push('mobile')
    armed = true
    await $.session.attach({ surface: 'mobile', clientId: 'mobile:default' })
    // The startup timer fires; startup waits on the session's directory.
    await w.clock.advance(1)
    expect(w.spawned).toEqual([])
    roster.length = 0
    await $.session.detach({ surface: 'mobile', clientId: 'mobile:default', reason: 'detach' })
    unblock()
    await w.clock.advance(1)
    await w.clock.advance(1)
    expect(w.spawned).toEqual([])
    // A later client still starts the reads, once.
    roster.push('mobile')
    await $.session.attach({ surface: 'mobile', clientId: 'mobile:second' })
    await w.clock.advance(1)
    expect(w.spawned.filter((argv) => argv[2] === 'list').length).toBe(1)
  })

  // A client that re-attaches before the old startup resumes arms a startup
  // of its own: the old one, stopped by the detach, reads nothing.
  test('a startup stopped by a detach reads nothing after a re-attach', async ($, on) => {
    const roster: string[] = []
    let armed = false
    let unblock: () => void = () => undefined
    const until = new Promise<void>((r) => {
      unblock = r
    })
    const w = world(
      on,
      (argv) =>
        argv[2] === 'list' ? { stdout: listEnvelope(FP_A) } : { stdout: contextEnvelope(FP_A) },
      { surfaces: roster, cwdHold: { armed: () => armed, until } },
    )
    const lists = () => w.spawned.filter((argv) => argv[2] === 'list').length
    await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
    roster.push('mobile')
    armed = true
    await $.session.attach({ surface: 'mobile', clientId: 'mobile:default' })
    await w.clock.advance(1)
    roster.length = 0
    await $.session.detach({ surface: 'mobile', clientId: 'mobile:default', reason: 'detach' })
    roster.push('mobile')
    await $.session.attach({ surface: 'mobile', clientId: 'mobile:second' })
    await w.clock.advance(1)
    expect(lists()).toBe(1)
    unblock()
    await w.clock.advance(1)
    await w.clock.advance(1)
    expect(lists()).toBe(1)
  })

  // Found in review of #416: a Cancel stops the reads without disarming
  // them, so a startup still settling must see the stop itself.
  test('a cancel while startup settles starts no read', async ($, on) => {
    let unblock: () => void = () => undefined
    const until = new Promise<void>((r) => {
      unblock = r
    })
    let hang = true
    const w = world(
      on,
      (argv) => {
        if (argv[2] !== 'list') return { stdout: contextEnvelope(FP_A) }
        return hang ? { hang: true } : { stdout: listEnvelope(FP_A) }
      },
      // The first directory read is startup's.
      { cwdHold: { armed: () => true, until } },
    )
    const lists = () => w.spawned.filter((argv) => argv[2] === 'list').length
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    await w.clock.advance(1)
    expect(lists()).toBe(0)
    // /commitments reads while startup waits; its read hangs, so the pane
    // shows Cancel.
    await $.command.run({ command: 'commitments', args: '' } as never)
    await w.clock.advance(1)
    expect(lists()).toBe(1)
    const ui = await mountPane($)
    await ui.press({ key: 'cancel' })
    hang = false
    for (const release of w.holds.splice(0)) release()
    unblock()
    await w.clock.advance(1)
    await w.clock.advance(1)
    expect(lists()).toBe(1)
  })

  // /clear while startup settles: the read after the reset is the only one.
  test('a /clear while startup settles reads once, after the reset', async ($, on) => {
    let unblock: () => void = () => undefined
    const until = new Promise<void>((r) => {
      unblock = r
    })
    const w = world(
      on,
      (argv) =>
        argv[2] === 'list' ? { stdout: listEnvelope(FP_A) } : { stdout: contextEnvelope(FP_A) },
      { cwdHold: { armed: () => true, until } },
    )
    const lists = () => w.spawned.filter((argv) => argv[2] === 'list').length
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    await w.clock.advance(1)
    await $.session.end({ reason: 'clear' } as never)
    await $.classic.SessionStart({ source: 'clear' } as never)
    await w.clock.advance(1)
    expect(lists()).toBe(1)
    unblock()
    await w.clock.advance(1)
    await w.clock.advance(1)
    expect(lists()).toBe(1)
  })

  // #269: a stop landing while a read records that its context moved
  // mid-read must not be undone by that read queueing its one re-run.
  for (const stop of ['cancel', 'detach'] as const) {
    test(`a ${stop} while a read records a context change runs no further read`, async ($, on) => {
      const roster: string[] = []
      let probes = 0
      let releaseSet: () => void = () => undefined
      let holding = false
      const w = world(
        on,
        (argv) => {
          // The old key for the probe after the startup read and the one
          // before the periodic read; rotated while that read runs.
          if (argv[2] === 'context') return { stdout: contextEnvelope(++probes <= 2 ? FP_A : FP_B) }
          return { stdout: listEnvelope(FP_A) }
        },
        { surfaces: roster },
      )
      // Holds the write that records the context change, until the stop.
      on('state.set', async (_$, e, next) => {
        const value = (e as { value?: { status?: string; pending?: string | null } }).value
        if (!holding && value?.status === 'verifying' && value.pending === 'context_changed') {
          holding = true
          await new Promise<void>((r) => {
            releaseSet = r
          })
        }
        return next(e)
      })
      await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
      roster.push('mobile')
      await $.session.attach({ surface: 'mobile', clientId: 'mobile:default' })
      await w.clock.advance(1)
      const lists = () => w.spawned.filter((argv) => argv[2] === 'list').length
      expect(lists()).toBe(1)
      const ui = await mountPane($)
      await w.clock.advance(5 * 60_000)
      expect(holding).toBe(true)
      expect(lists()).toBe(2)
      if (stop === 'cancel') {
        await ui.press({ key: 'cancel' })
      } else {
        roster.length = 0
        await $.session.detach({ surface: 'mobile', clientId: 'mobile:default', reason: 'detach' })
      }
      releaseSet()
      await w.clock.advance(1)
      await w.clock.advance(1)
      expect(lists()).toBe(2)
      expect(await textOf(ui)).not.toContain(TOPIC)
    })
  }

  // A detail read that finds its context changed asks for the list again:
  // when its probe disagrees with its answer (probe), or when the answer
  // itself names another context (answer). The write recording that is held,
  // so a stop or a Back can land there. rotate() moves the key after the
  // startup read.
  function detailChange(
    on: On,
    path: 'probe' | 'answer',
    opts: { surfaces?: string[]; hangLists?: () => boolean } = {},
  ) {
    let current = FP_A
    let held = false
    let release: () => void = () => undefined
    const w = world(
      on,
      (argv) => {
        if (argv[2] === 'context') return { stdout: contextEnvelope(current) }
        if (argv[2] === 'show') return { stdout: showEnvelope(path === 'probe' ? FP_A : FP_B) }
        if (opts.hangLists?.()) return { hang: true }
        return {
          stdout: listEnvelope(current, current === FP_A ? TOPIC : 'Read under the new key'),
        }
      },
      { surfaces: opts.surfaces },
    )
    on('state.set', async (_$, e, next) => {
      const value = (e as { value?: { detail?: { error?: { kind?: string } | null } | null } })
        .value
      if (!held && value?.detail?.error?.kind === 'context_changed') {
        held = true
        await new Promise<void>((r) => {
          release = r
        })
      }
      return next(e)
    })
    const lists = () => w.spawned.filter((argv) => argv[2] === 'list').length
    return {
      w,
      lists,
      rotate: () => {
        current = FP_B
      },
      held: () => held,
      release: () => release(),
    }
  }

  for (const path of ['probe', 'answer'] as const) {
    test(`a detach while a detail records a context change (${path}) reads no more`, async ($, on) => {
      const roster: string[] = []
      const d = detailChange(on, path, { surfaces: roster })
      await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
      roster.push('mobile')
      await $.session.attach({ surface: 'mobile', clientId: 'mobile:default' })
      await d.w.clock.advance(1)
      expect(d.lists()).toBe(1)
      const ui = await mountPane($)
      d.rotate()
      fire(ui.press({ key: OPEN_ROW }))
      await d.w.clock.advance(1)
      expect(d.held()).toBe(true)
      roster.length = 0
      await $.session.detach({ surface: 'mobile', clientId: 'mobile:default', reason: 'detach' })
      d.release()
      await d.w.clock.advance(1)
      await d.w.clock.advance(1)
      expect(d.lists()).toBe(1)
    })
  }

  test('a cancel while a detail records a context change reads no more', async ($, on) => {
    let hang = false
    const d = detailChange(on, 'probe', { hangLists: () => hang })
    await start($, d.w.clock)
    const ui = await mountPane($)
    d.rotate()
    fire(ui.press({ key: OPEN_ROW }))
    await d.w.clock.advance(1)
    expect(d.held()).toBe(true)
    // The periodic refresh finds the new key and clears the rows and the
    // detail; its read hangs, so the list shows Cancel.
    hang = true
    await d.w.clock.advance(5 * 60_000)
    expect(d.lists()).toBe(2)
    await ui.press({ key: 'cancel' })
    hang = false
    d.release()
    for (const release of d.w.holds.splice(0)) release()
    await d.w.clock.advance(1)
    await d.w.clock.advance(1)
    expect(d.lists()).toBe(2)
  })

  // A Back is no stop: the rows behind the detail were read under the old
  // key, and the list read the detail asked for still replaces them.
  test('a Back while a detail records a context change still reads the list again', async ($, on) => {
    const d = detailChange(on, 'probe')
    await start($, d.w.clock)
    expect(d.lists()).toBe(1)
    const ui = await mountPane($)
    d.rotate()
    fire(ui.press({ key: OPEN_ROW }))
    await d.w.clock.advance(1)
    expect(d.held()).toBe(true)
    await ui.press({ key: 'back' })
    d.release()
    await d.w.clock.advance(1)
    await d.w.clock.advance(1)
    expect(d.lists()).toBe(2)
    const text = await textOf(ui)
    expect(text).toContain('Read under the new key')
    expect(text).not.toContain(TOPIC)
  })

  test('a refresh that clears an open detail stops its read', async ($, on) => {
    let fingerprint = FP_A
    const w = world(on, (argv) => {
      if (argv[2] === 'context') return { stdout: contextEnvelope(fingerprint) }
      if (argv[2] === 'show') return { hang: true }
      return { stdout: listEnvelope(fingerprint) }
    })
    await start($, w.clock)
    const ui = await mountPane($)
    fire(ui.press({ key: OPEN_ROW }))
    await w.clock.advance(1)
    expect(w.spawned.some((argv) => argv[2] === 'show')).toBe(true)
    // The key changed: the refresh's context check answers another
    // fingerprint and clears the rows and the detail. Asked from the command,
    // well inside the read ceiling, so only the clear can end the child.
    fingerprint = FP_B
    await $.command.run({ command: 'commitments', args: '' } as never)
    await w.clock.advance(1)
    for (const release of w.holds.splice(0)) release()
    await w.clock.advance(1)
    expect(w.returned.some((argv) => argv[2] === 'show')).toBe(true)
    expect(await textOf(ui)).not.toContain('Full commitment text')
  })

  test('a session that draws nowhere reads nothing until a client attaches', async ($, on) => {
    const w = world(on, (argv) =>
      argv[2] === 'list' ? { stdout: listEnvelope(FP_A) } : { stdout: contextEnvelope(FP_A) },
    )
    await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
    await w.clock.advance(15 * 60_000)
    expect(w.spawned.length).toBe(0)
    await $.session.attach({ surface: 'mobile', clientId: 'mobile:default' })
    await w.clock.advance(1)
    expect(w.spawned.filter((argv) => argv[2] === 'list').length).toBe(1)
  })

  test('a reload after a client attached keeps the background reads, without doubling them', async ($, on) => {
    const w = world(on, (argv) =>
      argv[2] === 'list' ? { stdout: listEnvelope(FP_A) } : { stdout: contextEnvelope(FP_A) },
    )
    await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
    await $.session.attach({ surface: 'mobile', clientId: 'mobile:default' })
    await $.session.attach({ surface: 'mobile', clientId: 'mobile:second' })
    await w.clock.advance(1)
    // The reload: the attached client is the surface it starts with.
    await $.session.start({ cwd: '/repo', surface: 'mobile', isInteractive: false })
    await w.clock.advance(15 * 60_000)
    const lists = w.spawned.filter((argv) => argv[2] === 'list').length
    // One read at attach, one after the reload, then one per five minutes.
    expect(lists).toBe(5)
  })

  test('one session start keeps one refresh timer', async ($, on) => {
    const w = world(on, (argv) =>
      argv[2] === 'list' ? { stdout: listEnvelope(FP_A) } : { stdout: contextEnvelope(FP_A) },
    )
    await start($, w.clock)
    await w.clock.advance(15 * 60_000)
    // The first read, then one per five minutes: no duplicate intervals.
    expect(w.spawned.filter((argv) => argv[2] === 'list').length).toBe(4)
  })

  test('a second session.start in the same environment does not stack timers', async ($, on) => {
    const w = world(on, (argv) =>
      argv[2] === 'list' ? { stdout: listEnvelope(FP_A) } : { stdout: contextEnvelope(FP_A) },
    )
    await start($, w.clock)
    await start($, w.clock)
    await w.clock.advance(5 * 60_000)
    // One read per start, then ONE per interval.
    expect(w.spawned.filter((argv) => argv[2] === 'list').length).toBe(3)
  })

  test('a reload during a read counts it as cancelled and reads again', async ($, on) => {
    let release: () => void = () => undefined
    let reads = 0
    const w = world(on, (argv) => {
      if (argv[2] !== 'list') return { stdout: contextEnvelope(FP_A) }
      reads++
      return reads === 1
        ? {
            wait: new Promise<void>((r) => {
              release = r
            }),
            stdout: listEnvelope(FP_A),
          }
        : { stdout: listEnvelope(FP_A, 'After the reload') }
    })
    await start($, w.clock)
    // A reload runs session.start again with the state the host kept.
    await start($, w.clock)
    release()
    await w.clock.advance(1)
    expect(await textOf(await mountPane($))).toContain('After the reload')
  })

  test('a reload during a detail read closes the detail instead of leaving it loading', async ($, on) => {
    let release: () => void = () => undefined
    const w = world(on, (argv) => {
      if (argv[2] === 'context') return { stdout: contextEnvelope(FP_A) }
      if (argv[2] === 'show')
        return {
          wait: new Promise<void>((r) => {
            release = r
          }),
          stdout: showEnvelope(FP_A),
        }
      return { stdout: listEnvelope(FP_A) }
    })
    await start($, w.clock)
    const ui = await mountPane($)
    fire(ui.press({ key: OPEN_ROW }))
    await w.clock.advance(1)
    // A reload runs session.start again with the state the host kept.
    await start($, w.clock)
    release()
    await w.clock.advance(1)
    const text = await textOf(ui)
    expect(text).not.toContain('Loading')
    expect(text).toContain(TOPIC)
  })

  test('GitHub lookups are on by default and reach the binary', async ($, on) => {
    const w = world(on, (argv) =>
      argv[2] === 'context' ? { stdout: contextEnvelope(FP_A) } : { stdout: listEnvelope(FP_A) },
    )
    await start($, w.clock)
    const before = w.spawned.filter((argv) => argv[2] === 'list')
    expect(before.at(-1)).toContain('--github')
    expect(before.length).toBe(1)
  })

  test('a refresh that throws outside its own handling is shown, not swallowed', async ($, on) => {
    const w = world(on, () => ({ stdout: listEnvelope(FP_A) }), { cwdThrows: true })
    await start($, w.clock)
    expect(await textOf(await mountPane($))).toContain('ERROR')
  })
})

describe('the age of what is shown stays visible', () => {
  // #269: a refresh that fails under the same context keeps an open detail,
  // and its stale mark showed only after Back.
  test('an open detail says the list went stale, and how old its rows are', async ($, on) => {
    let reads = 0
    const w = world(on, (argv) => {
      if (argv[2] === 'context') return { stdout: contextEnvelope(FP_A) }
      if (argv[2] === 'show') return { stdout: showEnvelope(FP_A) }
      return ++reads === 1
        ? { stdout: listEnvelope(FP_A) }
        : { stdout: errorEnvelope('unavailable', FP_A) }
    })
    await start($, w.clock)
    const ui = await mountPane($)
    await ui.press({ key: OPEN_ROW })
    await w.clock.advance(1)
    await w.clock.advance(5 * 60_000)
    const text = await textOf(ui)
    const now = w.clock.now()
    expect(text).toContain('Full commitment text')
    expect(text).toContain(`STALE since ${shown(Date.UTC(2026, 9, 7, 12, 5), now)}`)
    expect(text).toContain(`Rows from ${shown(Date.UTC(2026, 9, 7, 12), now)}`)
  })

  test(
    'stale rows from an earlier day carry their date',
    { options: { refresh_minutes: 60 } },
    async ($, on) => {
      let reads = 0
      const w = world(on, (argv) => {
        if (argv[2] === 'context') return { stdout: contextEnvelope(FP_A) }
        return ++reads === 1
          ? { stdout: listEnvelope(FP_A) }
          : { stdout: errorEnvelope('unavailable', FP_A) }
      })
      await start($, w.clock)
      const ui = await mountPane($)
      const failed = Date.UTC(2026, 9, 7, 13)
      await w.clock.advance(60 * 60_000)
      expect(await textOf(ui)).toContain(`STALE since ${shown(failed, failed)}`)
      // A day on, in any zone past its midnight, the failed refreshes redraw
      // on the new day.
      await w.clock.advance(24 * 60 * 60_000)
      const now = w.clock.now()
      expect(shown(failed, now)).toContain('7 Oct')
      const text = await textOf(ui)
      expect(text).toContain(`STALE since ${shown(failed, now)}`)
      expect(text).toContain(`Rows from ${shown(Date.UTC(2026, 9, 7, 12), now)}`)
    },
  )

  // #400: nothing else redraws a pane between refreshes, so one drawn before
  // midnight kept showing its time as today's.
  test('a pane left as it is past midnight is drawn again with the date', async ($, on) => {
    const w = world(on, (argv) =>
      argv[2] === 'list' ? { stdout: listEnvelope(FP_A) } : { stdout: contextEnvelope(FP_A) },
    )
    // No surface at start, so no background refresh: the command's read is
    // the only one, and only the midnight redraw can draw the pane again.
    await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
    await $.command.run({ command: 'commitments', args: '' } as never)
    await w.clock.advance(1)
    const ui = await mountPane($)
    // Midnight in the zone the module runtime reports: the host's.
    const zone = hostZone()
    const first = Date.UTC(2026, 9, 7, 12)
    const midnight = nextMidnight({ now: first, zone })
    expect(await textOf(ui)).toContain(`Updated ${shown(first, first)}`)
    await w.clock.set(midnight - 60_000)
    expect(await textOf(ui)).toContain(`Updated ${shown(first, first)}`)
    await w.clock.set(midnight)
    expect(shown(first, midnight)).toContain('Oct')
    expect(await textOf(ui)).toContain(`Updated ${shown(first, midnight)}`)
    expect(w.spawned.filter((argv) => argv[2] === 'list').length).toBe(1)
    // The redraw re-arms: a read on the next day is redrawn at its midnight.
    const second = midnight + 12 * 60 * 60_000
    await w.clock.set(second)
    await $.command.run({ command: 'commitments', args: '' } as never)
    await w.clock.advance(1)
    expect(await textOf(ui)).toContain(`Updated ${shown(second, second)}`)
    const next = nextMidnight({ now: second, zone })
    await w.clock.set(next)
    expect(await textOf(ui)).toContain(`Updated ${shown(second, next)}`)
    expect(shown(second, next)).not.toBe(shown(second, second))
  })

  test('a refresh in progress says how old the rows it keeps showing are', async ($, on) => {
    let reads = 0
    let release: () => void = () => undefined
    const w = world(on, (argv) => {
      if (argv[2] === 'context') return { stdout: contextEnvelope(FP_A) }
      if (++reads === 1) return { stdout: listEnvelope(FP_A) }
      const wait = new Promise<void>((r) => {
        release = r
      })
      return { wait, stdout: listEnvelope(FP_A) }
    })
    await start($, w.clock)
    const ui = await mountPane($)
    await w.clock.advance(5 * 60_000)
    const text = await textOf(ui)
    const now = w.clock.now()
    expect(text).toContain(TOPIC)
    expect(text).toContain(`Refreshing… Rows from ${shown(Date.UTC(2026, 9, 7, 12), now)}`)
    release()
    await w.clock.advance(1)
    expect(await textOf(ui)).toContain(`Updated ${shown(Date.UTC(2026, 9, 7, 12, 5), now)}`)
  })
})

describe('the compact list', () => {
  test('a wide-character project puts the status on its own line in a narrow pane', async ($, on) => {
    const envelope = JSON.parse(listEnvelope(FP_A))
    envelope.context.project.name = '日本語日本語'
    const w = world(on, (argv) =>
      argv[2] === 'list' ? { stdout: JSON.stringify(envelope) } : { stdout: contextEnvelope(FP_A) },
    )
    await start($, w.clock)
    const ui = await mountPane($, 'terminal', 54)
    const header = await ui.find({ key: 'header' })
    expect(header?.props.flexDirection).toBe('column')
    expect(header?.text).toContain('日本語日本語')
    expect(header?.text).toContain('Updated')
  })

  test(
    'auto_open opens the pane once a session, not again at each reload',
    { options: { auto_open: true } },
    async ($, on) => {
      const w = world(on, (argv) =>
        argv[2] === 'list' ? { stdout: listEnvelope(FP_A) } : { stdout: contextEnvelope(FP_A) },
      )
      await start($, w.clock)
      expect(w.opens).toEqual([PANE])
      // A reload (an option changed in /config, say) runs session.start again
      // with the state the host kept.
      await start($, w.clock)
      await start($, w.clock)
      expect(w.opens).toEqual([PANE])
      // Opening it by hand still opens it.
      await $.command.run({ command: 'commitments', args: '' } as never)
      expect(w.opens).toEqual([PANE, PANE])
    },
  )

  test('the status bar says checking, never loading, while a refresh checks the context', async ($, on) => {
    let release: () => void = () => undefined
    let probes = 0
    const w = world(on, (argv) => {
      if (argv[2] === 'context') {
        if (++probes !== 2) return { stdout: contextEnvelope(FP_A) }
        const wait = new Promise<void>((r) => {
          release = r
        })
        return { wait, stdout: contextEnvelope(FP_A) }
      }
      return { stdout: listEnvelope(FP_A) }
    })
    await start($, w.clock)
    expect(w.statuses.at(-1)).toBe('3ngram: 1 open · 0 overdue')
    const from = w.statuses.length
    await w.clock.advance(5 * 60_000)
    // The probe before the read is still running: no counts, and no "loading".
    expect(w.statuses.at(-1)).toBe('3ngram: checking')
    release()
    await w.clock.advance(1)
    expect(w.statuses.at(-1)).toBe('3ngram: 1 open · 0 overdue')
    expect(w.statuses.slice(from)).not.toContain('3ngram: loading')
  })

  test("an error shows the binary's hint, dim, under it", async ($, on) => {
    const failed = JSON.parse(errorEnvelope('bad_response', FP_A))
    failed.error = { kind: 'bad_response', route: 'briefing', hint: 'response body too large' }
    const w = world(on, () => ({ stdout: JSON.stringify(failed) }))
    await start($, w.clock)
    const ui = await mountPane($)
    expect(await textOf(ui)).toContain('ERROR: The server sent a response the panel cannot read.')
    const hint = await ui.find({ type: 'Text', text: '3ngram-hook: response body too large' })
    expect(hint?.props.dimColor).toBe(true)
  })

  test('sections are headed by a mark and a word, and the status shares the header line where it fits', async ($, on) => {
    const w = world(on, (argv) =>
      argv[2] === 'list' ? { stdout: listEnvelope(FP_A) } : { stdout: contextEnvelope(FP_A) },
    )
    await start($, w.clock)
    for (const [columns, direction] of [
      [100, 'row'],
      [30, 'column'],
    ] as const) {
      const ui = await mountPane($, 'terminal', columns)
      const header = await ui.find({ key: 'header' })
      expect(header?.text).toContain('3ngram · project demo · any scope')
      expect(header?.props.flexDirection).toBe(direction)
      const section = await ui.find({ type: 'Text', text: '◦ OPEN (1)' })
      expect(section?.props.bold).toBe(true)
      const row = await ui.find({ key: 'row-00000000-0000-4000-8000-a00000000001' })
      expect(row?.props.paddingLeft).toBe(2)
      await ui.unmount()
    }
  })
})
