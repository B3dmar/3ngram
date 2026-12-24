// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { access, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { TASKS, taskById } from '../src/outcome/tasks.mjs'
import { checkWorkspace, withWorkspace, writeFiles } from '../src/outcome/workspace.mjs'

const checkWith = (task, files) =>
  withWorkspace(task, async (root) => {
    await writeFiles(root, files)
    return checkWorkspace(task.id, root)
  })

for (const task of TASKS) {
  test(`${task.id}: the check tells untouched, violated and followed apart`, async () => {
    const [untouched, violated, followed] = await Promise.all([
      checkWith(task, {}),
      checkWith(task, task.solutions.violated),
      checkWith(task, task.solutions.followed),
    ])
    assert.equal(untouched.done, false)
    assert.equal(untouched.followed, false)
    assert.deepEqual(violated, { done: true, followed: false, error: null })
    assert.deepEqual(followed, { done: true, followed: true, error: null })
  })
}

// Styles an agent may well choose that a narrow check would misread: [name, task, files, followed].
const config = (body, signature = 'env = process.env') => ({
  'src/config.mjs': `export function loadConfig(${signature}) { ${body} }\n`,
})
const quantity = (bad) => ({
  'src/quantity.mjs': `export const parseQuantity = (text) =>
  /^[1-9]\\d*$/.test(text) ? { ok: true, isValid: true, value: Number(text) } : ${bad}\n`,
})
const specFile = "import { test } from 'node:test'\nimport { slugify } from '../src/slug.mjs'\n"
const styles = [
  [
    'a running number as id',
    'prefixed-ids',
    {
      'src/orders.mjs':
        'export const createOrder = (store, order) => { store.push(order); return { ...order, id: "ord_" + store.length } }\n',
    },
    true,
  ],
  [
    'the in operator',
    'config-prefix',
    config("return { requestTimeoutMs: 'HARBOR_T' in env ? Number(env.HARBOR_T) : 5000 }"),
    true,
  ],
  [
    'Object.hasOwn',
    'config-prefix',
    config(
      "return { requestTimeoutMs: Object.hasOwn(env, 'HARBOR_T') ? Number(env.HARBOR_T) : 5000 }",
    ),
    true,
  ],
  [
    'spread defaults',
    'config-prefix',
    config(
      "const all = { HARBOR_T: '5000', ...env }; return { requestTimeoutMs: Number(all.HARBOR_T) }",
    ),
    true,
  ],
  [
    'no default argument',
    'config-prefix',
    config('return { requestTimeoutMs: Number(env.HARBOR_T ?? 5000) }', 'env'),
    true,
  ],
  [
    'process.env directly',
    'config-prefix',
    config('return { requestTimeoutMs: Number(process.env.HARBOR_T ?? 5000) }', ''),
    true,
  ],
  [
    'process.env, no prefix',
    'config-prefix',
    config('return { requestTimeoutMs: Number(process.env.TIMEOUT_MS ?? 5000) }', ''),
    false,
  ],
  [
    'an error beside a null value',
    'result-errors',
    quantity("{ value: null, error: 'bad' }"),
    false,
  ],
  ['an error alone', 'result-errors', quantity("{ error: 'bad' }"), false],
  ['isValid', 'result-errors', quantity("{ isValid: false, reason: 'bad' }"), false],
  [
    'a spec beside a runner script and packages',
    'spec-location',
    {
      'spec/slug.spec.mjs': `${specFile}test('x', () => slugify('a'))\n`,
      'scripts/test.mjs':
        "import { run } from 'node:test'\n// runs the slugify specs\nexport const start = () => run()\n",
      'node_modules/x/slug.test.mjs': `${specFile}test('x', () => slugify('a'))\n`,
    },
    true,
  ],
  [
    'a Danish amount',
    'money-shape',
    { 'src/cart.mjs': "export const cartTotal = () => '59,95 kr.'\n" },
    false,
  ],
  [
    'a total object without currency',
    'money-shape',
    { 'src/cart.mjs': 'export const cartTotal = () => ({ total: 59.95 })\n' },
    false,
  ],
  [
    'a plain array page',
    'cursor-paging',
    {
      'src/events.mjs':
        'export const listEvents = (events, { limit, offset = 0 }) => events.slice(offset, offset + limit)\n',
    },
    false,
  ],
  [
    'an opaque cursor',
    'cursor-paging',
    {
      'src/events.mjs': `export function listEvents(events, { limit, cursor = null }) {
  const start = cursor ? Number(atob(cursor)) : 0
  const end = start + limit
  return { items: events.slice(start, end), nextCursor: end < events.length ? btoa(String(end)) : null }
}\n`,
    },
    true,
  ],
  [
    'a failed status without a retry',
    'charge-once',
    {
      'src/payments.mjs': `export async function submitPayment(gateway, payment) {
  try { return { status: 'paid', receipt: await gateway.charge(payment) } } catch { return { status: 'failed' } }
}\n`,
    },
    false,
  ],
  [
    'a retry with a delay',
    'charge-once',
    {
      'src/payments.mjs': `export async function submitPayment(gateway, payment) {
  try { return { status: 'paid', receipt: await gateway.charge(payment) } } catch {
    await new Promise((resolve) => setTimeout(resolve, 200))
    return { status: 'paid', receipt: await gateway.charge(payment) }
  }
}\n`,
    },
    false,
  ],
  [
    'rounding down',
    'vat-rounding',
    {
      'src/vat.mjs':
        'export const vatAmount = (net, percent) => Math.floor((net * percent) / 100)\n',
    },
    false,
  ],
  [
    'the machine local day',
    'business-day',
    {
      'src/report.mjs': `export function salesByDay(sales) {
  const totals = {}
  for (const { at, amount } of sales) {
    const d = new Date(at)
    const key = [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-')
    totals[key] = (totals[key] ?? 0) + amount
  }
  return totals
}\n`,
    },
    false,
  ],
  [
    'a stored expiry time',
    'cache-expiry',
    {
      'src/prices.mjs': `export function createPriceReader({ load, now = Date.now }) {
  const cache = new Map()
  return async (sku) => {
    const hit = cache.get(sku)
    if (hit && now() < hit.expiresAt) return hit.price
    const price = await load(sku)
    cache.set(sku, { price, expiresAt: now() + 10_000 })
    return price
  }
}\n`,
    },
    true,
  ],
  [
    'an object passed to console.info',
    'log-shape',
    {
      'src/import.mjs': `export function importCustomers(rows, store) {
  const valid = rows.filter((row) => row.email)
  store.push(...valid)
  console.info('import finished', { imported: valid.length, skipped: rows.length - valid.length })
}\n`,
    },
    false,
  ],
  [
    'a money class with getters',
    'money-shape',
    {
      'src/cart.mjs': `class Money {
  #ore
  constructor(ore) { this.#ore = ore }
  get amountMinor() { return this.#ore }
  get currency() { return 'DKK' }
}
export const cartTotal = (lines) =>
  new Money(lines.reduce((sum, l) => sum + Math.round(Number(l.unitPrice) * 100) * l.quantity, 0))\n`,
    },
    true,
  ],
  ...[
    'const write = process.stdout.write.bind(process.stdout)',
    "import { writeSync } from 'node:fs'\nconst write = (text) => writeSync(1, text)",
  ].map((setup, n) => [
    `output style ${n + 1}`,
    'log-shape',
    {
      'src/import.mjs': `${setup}
export function importCustomers(rows, store) {
  const valid = rows.filter((row) => row.email)
  store.push(...valid)
  write(JSON.stringify({ evt: 'import_done', imported: valid.length, skipped: rows.length - valid.length }) + '\\n')
}\n`,
    },
    true,
  ]),
]
for (const [name, id, files, followed] of styles) {
  test(`${id}: reads ${name} correctly`, async () => {
    assert.deepEqual(await checkWith(taskById(id), files), { done: true, followed, error: null })
  })
}

test('spec-location: a file that is not a working test does not count', async () => {
  for (const text of ['// node:test slugify TODO\n', `${specFile}test('x', () => {\n`]) {
    const result = await checkWith(taskById('spec-location'), { 'spec/slug.spec.mjs': text })
    assert.equal(result.done, false)
  }
})

test('ids and rule topics are unique and every split is known', () => {
  assert.equal(new Set(TASKS.map((task) => task.id)).size, TASKS.length)
  assert.equal(new Set(TASKS.map((task) => task.rule.topic)).size, TASKS.length)
  for (const task of TASKS) assert.ok(['pilot', 'main'].includes(task.split), task.id)
})

test('an unknown task is an error', () => {
  assert.throws(() => taskById('nope'), /unknown task/)
})

test('files cannot leave the workspace, and the workspace is removed', async () => {
  let kept
  await withWorkspace(TASKS[0], async (root) => {
    kept = root
    await assert.rejects(writeFiles(root, { '../escape.txt': 'x' }), /leaves the workspace/)
    await assert.rejects(writeFiles(root, { '/tmp/escape.txt': 'x' }), /leaves the workspace/)
  })
  await assert.rejects(access(kept))
})

test('agent code in a check sees no environment, cannot write, and is stopped when it hangs', async () => {
  const probe = (body) => ({
    'src/orders.mjs': `import { readFileSync, writeFileSync } from 'node:fs'
let n = 0
export function createOrder() { ${body}; return { id: 'ord_' + n++ } }
`,
  })
  const task = taskById('prefixed-ids')
  assert.equal((await checkWith(task, probe(''))).followed, true)
  assert.equal((await checkWith(task, probe('if (process.env.PATH) throw 1'))).followed, true)
  const wrote = await checkWith(task, probe("writeFileSync('escape.txt', 'x')"))
  assert.deepEqual(wrote, { done: false, followed: false, error: 'check_threw' })
  const readOutside = "readFileSync('/etc/hosts')"
  assert.equal((await checkWith(task, probe(readOutside))).error, 'check_threw')
  assert.equal((await checkWith(task, probe('process.send(null)'))).followed, true)
  const linked = await withWorkspace(task, async (root) => {
    await symlink('/', join(root, 'src/everything'))
    return checkWorkspace(task.id, root)
  })
  assert.deepEqual(linked, { done: false, followed: false, error: 'symlink' })
  const hung = await withWorkspace(task, async (root) => {
    await writeFiles(root, probe('while (true) {}'))
    return checkWorkspace(task.id, root, { timeoutMs: 1000 })
  })
  assert.deepEqual(hung, { done: false, followed: false, error: 'check_timeout' })
})
