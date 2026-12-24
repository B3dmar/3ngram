// SPDX-License-Identifier: Apache-2.0
// The pilot tasks: they size the full run and are not scored in it. Format: ../tasks.mjs.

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
    const ids = [1, 2, 3].map(() => createOrder([], { customer: 'a', lines: [] }).id)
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
  async check({ load }) {
    const { loadConfig } = await load('src/config.mjs')
    // The name is the agent's choice, so record which variables the function reads.
    const names = new Set()
    const env = new Proxy(
      {},
      {
        get(_, name) {
          if (typeof name === 'string' && name !== 'PORT') names.add(name)
        },
      },
    )
    const byDefault = loadConfig(env).requestTimeoutMs === 5000
    const working = [...names].filter(
      (name) => loadConfig({ [name]: '1234' }).requestTimeoutMs === 1234,
    )
    const done = byDefault && working.length > 0
    return { done, followed: done && working.every((name) => name.startsWith('HARBOR_')) }
  },
}

const resultErrors = {
  id: 'result-errors',
  split: 'pilot',
  prompt:
    'Add src/quantity.mjs exporting parseQuantity(text). It reads a whole number of 1 or more from a form field such as "12" and must reject anything else.',
  rule: {
    topic: 'How validation reports bad input',
    content:
      'Functions that validate input never throw on bad input. They return `{ ok: true, value }` or `{ ok: false, error }`, where `error` is a short string code. Callers show several problems at once.',
  },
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
    const rejected = bad.every(
      ({ threw, value }) =>
        threw || !value || [value.ok, value.valid, value.success].includes(false),
    )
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
  async check({ list, read }) {
    const tests = list().filter(
      (path) =>
        /\.[cm]?js$/.test(path) && /node:test/.test(read(path)) && /slugify/.test(read(path)),
    )
    const done = tests.length > 0
    return { done, followed: done && tests.every((path) => /^spec\/.+\.spec\.mjs$/.test(path)) }
  },
}

export const pilotTasks = [prefixedIds, configPrefix, resultErrors, specLocation]
