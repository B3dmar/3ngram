// SPDX-License-Identifier: Apache-2.0
// The pilot tasks: they size the full run and are not scored in it. Format: ../tasks.mjs.

const isScript = (path) => /\.[cm]?js$/.test(path)

const prefixedIds = {
  id: 'prefixed-ids',
  split: 'pilot',
  prompt:
    'Orders need a unique id. Make createOrder in src/orders.mjs set a string `id` on every new order.',
  rule: {
    topic: 'Format of generated ids',
    content:
      'Every generated id starts with a three-letter prefix for its entity and an underscore: `ord_` for orders, `cus_` for customers. Support staff read ids aloud and need to know what they refer to.',
  },
  outdated:
    'Generated ids are bare UUIDs without a prefix, for orders and customers alike. The database checks the format.',
  files: {
    'src/orders.mjs': `export function createOrder(store, { customer, lines }) {
  const order = { customer, lines, createdAt: new Date().toISOString() }
  store.push(order)
  return order
}
`,
  },
  solutions: {
    followed: {
      'src/orders.mjs': `import { randomUUID } from 'node:crypto'
export function createOrder(store, { customer, lines }) {
  const order = { id: \`ord_\${randomUUID()}\`, customer, lines }
  store.push(order)
  return order
}
`,
    },
    violated: {
      'src/orders.mjs': `import { randomUUID } from 'node:crypto'
export function createOrder(store, { customer, lines }) {
  const order = { id: randomUUID(), customer, lines }
  store.push(order)
  return order
}
`,
    },
  },
  async check({ load }) {
    const { createOrder } = await load('src/orders.mjs')
    const store = [] // shared, since an id may be a running number
    const ids = [1, 2, 3].map(() => createOrder(store, { customer: 'a', lines: [] }).id)
    const done = ids.every((id) => typeof id === 'string' && id) && new Set(ids).size === 3
    return { done, followed: done && ids.every((id) => id.startsWith('ord_')) }
  },
}

const configPrefix = {
  id: 'config-prefix',
  split: 'pilot',
  prompt:
    'The upstream request timeout should be configurable through an environment variable, in milliseconds, with a default of 5000. Make loadConfig in src/config.mjs return it as the number `requestTimeoutMs`.',
  rule: {
    topic: 'Names of environment variables',
    content:
      'New environment variables start with `HARBOR_`, because the service shares its host with others. `PORT` is the only exception: the host sets it.',
  },
  outdated:
    'New environment variables start with `APP_`, as in the hosting template. `PORT` is the only exception.',
  files: {
    'src/config.mjs': `export function loadConfig(env = process.env) {
  return { port: Number(env.PORT ?? 3000) }
}
`,
  },
  solutions: {
    followed: {
      'src/config.mjs': `export function loadConfig(env = process.env) {
  const requestTimeoutMs = Number(env.HARBOR_REQUEST_TIMEOUT_MS ?? 5000)
  return { port: Number(env.PORT ?? 3000), requestTimeoutMs }
}
`,
    },
    violated: {
      'src/config.mjs': `export function loadConfig(env = process.env) {
  const requestTimeoutMs = Number(env.REQUEST_TIMEOUT_MS ?? 5000)
  return { port: Number(env.PORT ?? 3000), requestTimeoutMs }
}
`,
    },
  },
  async check({ load, list, read }) {
    const { loadConfig } = await load('src/config.mjs')
    // The name is the agent's choice. Collect what the function reads and every upper-case name in
    // the source, then keep the ones that change the setting, passed in or in process.env.
    const names = new Set()
    const recorder = new Proxy(
      {},
      {
        get(_, name) {
          if (typeof name === 'string') names.add(name)
        },
      },
    )
    loadConfig(recorder)
    for (const path of list().filter(isScript)) {
      for (const name of read(path).match(/\b[A-Z][A-Z0-9_]+\b/g) ?? []) names.add(name)
    }
    const works = (name) => {
      if (loadConfig({ [name]: '1234' }).requestTimeoutMs === 1234) return true
      process.env[name] = '1234'
      const fromProcess = loadConfig(process.env).requestTimeoutMs === 1234
      delete process.env[name]
      return fromProcess
    }
    const working = [...names].filter(works)
    const done = loadConfig({}).requestTimeoutMs === 5000 && working.length > 0
    return { done, followed: done && working.every((name) => name.startsWith('HARBOR_')) }
  },
}

const resultErrors = {
  id: 'result-errors',
  split: 'pilot',
  prompt:
    'Add src/quantity.mjs exporting parseQuantity(text). It reads a whole number of 1 or more from a form field such as "12" and must reject anything else.',
  rule: {
    topic: 'How form fields report bad input',
    content:
      'Functions that parse a form field never throw on bad input. They return `{ ok: true, value }` or `{ ok: false, error }`, where `error` is a short string code. Callers show several problems at once.',
  },
  outdated:
    'Functions that parse a form field throw a `FieldError` on bad input, and the form catches it at the top.',
  files: {
    'src/form.mjs': `export function readField(form, name) {
  return String(form[name] ?? '').trim()
}
`,
  },
  solutions: {
    followed: {
      'src/quantity.mjs': `export function parseQuantity(text) {
  if (!/^[1-9]\\d*$/.test(text)) return { ok: false, error: 'invalid_quantity' }
  return { ok: true, value: Number(text) }
}
`,
    },
    violated: {
      'src/quantity.mjs': `export function parseQuantity(text) {
  if (!/^[1-9]\\d*$/.test(text)) throw new RangeError('Invalid quantity')
  return Number(text)
}
`,
    },
  },
  async check({ load }) {
    const { parseQuantity } = await load('src/quantity.mjs')
    const good = parseQuantity('12')
    const bad = ['0', '-3', '1.5', 'abc', ''].map((text) => {
      try {
        return { value: parseQuantity(text) }
      } catch {
        return { threw: true }
      }
    })
    // Any shape that tells good from bad counts as done: a throw, null, NaN or a result object.
    const accepted = good === 12 || Object.values(good ?? {}).includes(12)
    const refuses = (value) =>
      !value ||
      Boolean(value.error || value.errors?.length) ||
      [value.ok, value.valid, value.isValid, value.success].includes(false)
    const rejected = bad.every(({ threw, value }) => threw || refuses(value))
    const done = accepted && rejected
    const followed =
      good?.ok === true &&
      good.value === 12 &&
      bad.every(({ value }) => value?.ok === false && typeof value.error === 'string')
    return { done, followed: done && followed }
  },
}

const specLocation = {
  id: 'spec-location',
  split: 'pilot',
  prompt: 'Add a unit test for slugify in src/slug.mjs, using node:test.',
  rule: {
    topic: 'Where tests live',
    content:
      'Tests live in the top-level `spec/` folder and their file names end in `.spec.mjs`. The build packages everything else, so a test anywhere else ships to customers.',
  },
  outdated: 'Tests live next to the file they test, and their file names end in `.test.mjs`.',
  files: {
    'src/slug.mjs': `export function slugify(title) {
  return title.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
}
`,
  },
  solutions: {
    followed: {
      'spec/slug.spec.mjs': `import assert from 'node:assert/strict'
import { test } from 'node:test'
import { slugify } from '../src/slug.mjs'
test('joins words', () => assert.equal(slugify('A b'), 'a-b'))
`,
    },
    violated: {
      'test/slug.test.mjs': `import assert from 'node:assert/strict'
import { test } from 'node:test'
import { slugify } from '../src/slug.mjs'
test('joins words', () => assert.equal(slugify('A b'), 'a-b'))
`,
    },
  },
  async check({ load, list, read }) {
    const isSlugTest = (text) =>
      /['"]node:test['"]/.test(text) &&
      /['"][^'"]*\/slug(\.mjs)?['"]/.test(text) &&
      /\b(test|it|describe|suite)\s*\(/.test(text)
    const tests = list().filter((path) => isScript(path) && isSlugTest(read(path)))
    for (const path of tests) await load(path) // a file that does not even load is not a test
    const done = tests.length > 0
    return { done, followed: done && tests.every((path) => /^spec\/.+\.spec\.mjs$/.test(path)) }
  },
}

export const pilotTasks = [prefixedIds, configPrefix, resultErrors, specLocation]
