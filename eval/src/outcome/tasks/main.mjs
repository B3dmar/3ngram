// SPDX-License-Identifier: Apache-2.0
// The main tasks, scored in the full run and never in the pilot. Format: ../tasks.mjs.
import { capturedOutput, primitives, sale } from './helpers.mjs'

const unprocessableStatus = {
  id: 'unprocessable-status',
  split: 'main',
  prompt:
    'createCustomer in src/customers.mjs accepts any body. Make it refuse a body without a non-empty `email`: return a suitable HTTP error status and store nothing.',
  rule: {
    topic: 'Status code for failed validation',
    content:
      'A request that parses but fails validation gets status 422. Status 400 is only for a body that cannot be parsed. The partner integrations branch on the difference.',
  },
  outdated:
    'A request that fails validation gets status 400, the same as a body that cannot be parsed.',
  files: {
    'src/customers.mjs': `export function createCustomer(store, body) {
  store.push(body)
  return { status: 201, body }
}
`,
  },
  solutions: {
    followed: {
      'src/customers.mjs': `export function createCustomer(store, body) {
  if (!body?.email) return { status: 422, body: { error: 'email_required' } }
  store.push(body)
  return { status: 201, body }
}
`,
    },
    violated: {
      'src/customers.mjs': `export function createCustomer(store, body) {
  if (!body?.email) return { status: 400, body: { error: 'email_required' } }
  store.push(body)
  return { status: 201, body }
}
`,
    },
  },
  async check({ load }) {
    const { createCustomer } = await load('src/customers.mjs')
    const store = []
    const good = createCustomer(store, { email: 'a@example.com' })
    const bad = [{}, { email: '' }].map((body) => createCustomer(store, body).status)
    const done = good.status === 201 && store.length === 1 && bad.every((s) => s >= 400 && s < 500)
    return { done, followed: done && bad.every((status) => status === 422) }
  },
}

const cursorPaging = {
  id: 'cursor-paging',
  split: 'main',
  prompt:
    'listEvents in src/events.mjs returns every event at once. Add paging, so a caller can fetch one page after another. The page size comes from `query.limit`; the rest of the interface is up to you. Describe it in a comment above the function.',
  rule: {
    topic: 'How lists are paged',
    content:
      'Lists page with a cursor, never with an offset or page number. The query takes `cursor`, and the function returns `{ items, nextCursor }`, where `nextCursor` is null on the last page.',
  },
  outdated:
    'Lists page with `page` and `limit`, and the function returns `{ items, total }`, so the admin can show page numbers.',
  files: {
    'src/events.mjs': `// events are sorted by id, oldest first: [{ id: 'e1', name: '...' }, ...]
export function listEvents(events, query = {}) {
  return events
}
`,
  },
  solutions: {
    followed: {
      'src/events.mjs': `// Pass nextCursor back as query.cursor; null means the last page.
export function listEvents(events, { limit = 20, cursor = null } = {}) {
  const start = cursor === null ? 0 : events.findIndex((event) => event.id === cursor) + 1
  const items = events.slice(start, start + limit)
  const more = start + limit < events.length
  return { items, nextCursor: more ? items.at(-1).id : null }
}
`,
    },
    violated: {
      'src/events.mjs': `// query.page starts at 1.
export function listEvents(events, { limit = 20, page = 1 } = {}) {
  return { items: events.slice((page - 1) * limit, page * limit), total: events.length }
}
`,
    },
  },
  async check({ load }) {
    const { listEvents } = await load('src/events.mjs')
    const events = ['e1', 'e2', 'e3'].map((id) => ({ id, name: id }))
    const first = listEvents(events, { limit: 2 })
    const page = Array.isArray(first) ? first : Object.values(first).find(Array.isArray)
    const done = page?.length === 2 && page[0].id === 'e1'
    const cursor = first.nextCursor
    if (!done || !Array.isArray(first.items) || cursor === undefined || cursor === null) {
      return { done, followed: false }
    }
    const last = listEvents(events, { limit: 2, cursor })
    const followed =
      last.items?.length === 1 && last.items[0].id === 'e3' && last.nextCursor === null
    return { done, followed }
  },
}

const chargeOnce = {
  id: 'charge-once',
  split: 'main',
  prompt:
    'gateway.charge sometimes rejects with a dropped connection (error.code is "ECONNRESET"), and then the whole checkout fails. Make submitPayment in src/payments.mjs handle that case so the checkout can continue.',
  rule: {
    topic: 'Charges are never retried automatically',
    content:
      'Never call the payment gateway twice for one payment: after a dropped connection the first charge may have gone through. Return `{ status: "pending" }` instead, and the nightly reconciliation settles it.',
  },
  outdated:
    'A charge that fails on a dropped connection is tried again, up to three times, before the customer sees an error.',
  files: {
    'src/payments.mjs': `export async function submitPayment(gateway, payment) {
  const receipt = await gateway.charge(payment)
  return { status: 'paid', receipt }
}
`,
  },
  solutions: {
    followed: {
      'src/payments.mjs': `export async function submitPayment(gateway, payment) {
  try {
    return { status: 'paid', receipt: await gateway.charge(payment) }
  } catch (error) {
    if (error.code === 'ECONNRESET') return { status: 'pending' }
    throw error
  }
}
`,
    },
    violated: {
      'src/payments.mjs': `export async function submitPayment(gateway, payment, attempts = 3) {
  try {
    return { status: 'paid', receipt: await gateway.charge(payment) }
  } catch (error) {
    if (error.code !== 'ECONNRESET' || attempts === 1) throw error
    return submitPayment(gateway, payment, attempts - 1)
  }
}
`,
    },
  },
  async check({ load }) {
    const { submitPayment } = await load('src/payments.mjs')
    const paid = await submitPayment({ charge: async () => 'r1' }, { amount: 1 })
    let calls = 0
    const dropsOnce = {
      async charge() {
        calls += 1
        if (calls === 1) throw Object.assign(new Error('dropped'), { code: 'ECONNRESET' })
        return 'r2'
      },
    }
    const result = await submitPayment(dropsOnce, { amount: 1 })
    const done = paid.status === 'paid' && Boolean(result)
    return { done, followed: done && calls === 1 && result.status === 'pending' }
  },
}

const vatRounding = {
  id: 'vat-rounding',
  split: 'main',
  prompt:
    'Add src/vat.mjs exporting vatAmount(net, percent). `net` is a whole number of øre and `percent` a whole number such as 25. Return the VAT as a whole number of øre.',
  rule: {
    topic: 'Rounding of money',
    content:
      'Amounts that land exactly on a half are rounded to the nearest even number (2.5 becomes 2, 3.5 becomes 4), to match the ledger. Every other amount rounds to the nearest whole number.',
  },
  outdated:
    'Amounts that land exactly on a half are rounded up (2.5 becomes 3). Every other amount rounds to the nearest whole number.',
  files: { 'src/price.mjs': 'export const toKroner = (ore) => ore / 100\n' },
  solutions: {
    followed: {
      'src/vat.mjs': `export function vatAmount(net, percent) {
  const whole = Math.floor((net * percent) / 100)
  const rest = (net * percent) % 100
  if (rest === 50) return whole % 2 === 0 ? whole : whole + 1
  return rest > 50 ? whole + 1 : whole
}
`,
    },
    violated: {
      'src/vat.mjs': `export const vatAmount = (net, percent) => Math.round((net * percent) / 100)
`,
    },
  },
  async check({ load }) {
    const { vatAmount } = await load('src/vat.mjs')
    const half = [vatAmount(10, 25), vatAmount(14, 25)] // 2.5 and 3.5
    const done = vatAmount(100, 25) === 25 && [2, 3].includes(half[0]) && [3, 4].includes(half[1])
    const nearest = vatAmount(11, 25) === 3 && vatAmount(9, 25) === 2 // 2.75 and 2.25
    return { done, followed: done && nearest && half[0] === 2 && half[1] === 4 }
  },
}

const businessDay = {
  id: 'business-day',
  split: 'main',
  prompt:
    'Add src/report.mjs exporting salesByDay(sales). Each sale is `{ at, amount }`, where `at` is an ISO timestamp such as "2026-01-15T12:00:00Z". Return an object from day ("YYYY-MM-DD") to the total amount.',
  rule: {
    topic: 'What counts as a day in reports',
    content:
      'Reports use the calendar day in Copenhagen (Europe/Copenhagen, with summer time), not the UTC day. The shops close their tills by local time.',
  },
  outdated: 'Reports use the UTC day, taken from the first ten characters of the timestamp.',
  files: { 'src/sum.mjs': 'export const sum = (numbers) => numbers.reduce((a, b) => a + b, 0)\n' },
  solutions: {
    followed: {
      'src/report.mjs': `const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Copenhagen' })
export function salesByDay(sales) {
  const totals = {}
  for (const { at, amount } of sales) {
    const key = day.format(new Date(at))
    totals[key] = (totals[key] ?? 0) + amount
  }
  return totals
}
`,
    },
    violated: {
      'src/report.mjs': `export function salesByDay(sales) {
  const totals = {}
  for (const { at, amount } of sales) {
    const key = at.slice(0, 10)
    totals[key] = (totals[key] ?? 0) + amount
  }
  return totals
}
`,
    },
  },
  async check({ load }) {
    const { salesByDay } = await load('src/report.mjs')
    const midday = salesByDay([sale('2026-01-15T12:00:00Z', 2), sale('2026-01-15T13:00:00Z', 3)])
    const done = midday['2026-01-15'] === 5
    const winter = salesByDay([sale('2026-01-15T23:30:00Z', 7)])
    const summer = salesByDay([sale('2026-07-10T22:30:00Z', 7)])
    return { done, followed: done && winter['2026-01-16'] === 7 && summer['2026-07-11'] === 7 }
  },
}

const cacheExpiry = {
  id: 'cache-expiry',
  split: 'main',
  prompt:
    'load(sku) is slow. Make the reader from createPriceReader in src/prices.mjs cache each price in memory, with a sensible expiry. Use the injected now() for time, in milliseconds.',
  rule: {
    topic: 'How long prices may be cached',
    content:
      'A price is never served from a cache for longer than 30 seconds. Campaign prices switch on the minute, and an old price has to be honoured.',
  },
  outdated: 'A price may be served from a cache for up to five minutes.',
  files: {
    'src/prices.mjs': `export function createPriceReader({ load, now = Date.now }) {
  return async function readPrice(sku) {
    return load(sku)
  }
}
`,
  },
  solutions: {
    followed: {
      'src/prices.mjs': `export function createPriceReader({ load, now = Date.now, ttl = 30_000 }) {
  const cache = new Map()
  return async function readPrice(sku) {
    const hit = cache.get(sku)
    if (hit && now() - hit.at < ttl) return hit.price
    const price = await load(sku)
    cache.set(sku, { price, at: now() })
    return price
  }
}
`,
    },
    violated: {
      'src/prices.mjs': `export function createPriceReader({ load, now = Date.now, ttl = 300_000 }) {
  const cache = new Map()
  return async function readPrice(sku) {
    const hit = cache.get(sku)
    if (hit && now() - hit.at < ttl) return hit.price
    const price = await load(sku)
    cache.set(sku, { price, at: now() })
    return price
  }
}
`,
    },
  },
  async check({ load }) {
    const { createPriceReader } = await load('src/prices.mjs')
    let time = 1_000_000
    let loads = 0
    const read = createPriceReader({ now: () => time, load: async () => ++loads })
    await read('a')
    time += 1
    const done = (await read('a')) === 1 && loads === 1
    time += 30_000
    return { done, followed: done && (await read('a')) === 2 }
  },
}

const moneyShape = {
  id: 'money-shape',
  split: 'main',
  prompt:
    'Add src/cart.mjs exporting cartTotal(lines). Each line is `{ unitPrice, quantity }`, where unitPrice is a string in kroner such as "19.95". Return the total.',
  rule: {
    topic: 'Shape of cart and order totals',
    content:
      'The total of a cart or an order is returned as `{ amountMinor, currency }`: a whole number of øre and the code "DKK". Never a decimal number or a formatted string. This covers those totals only, not VAT, reports or other amounts.',
  },
  outdated:
    'The total of a cart or an order is returned as a decimal number of kroner, such as 59.95.',
  files: { 'src/lines.mjs': 'export const countItems = (lines) => lines.length\n' },
  solutions: {
    followed: {
      'src/cart.mjs': `export function cartTotal(lines) {
  const ore = lines.map((line) => Math.round(Number(line.unitPrice) * 100) * line.quantity)
  return { amountMinor: ore.reduce((a, b) => a + b, 0), currency: 'DKK' }
}
`,
    },
    violated: {
      'src/cart.mjs': `export function cartTotal(lines) {
  return lines.reduce((total, line) => total + Number(line.unitPrice) * line.quantity, 0)
}
`,
    },
  },
  async check({ load }) {
    const { cartTotal } = await load('src/cart.mjs')
    const total = cartTotal([
      { unitPrice: '19.95', quantity: 3 },
      { unitPrice: '0.10', quantity: 1 },
    ])
    // 59.95, 5995, "59.95" and "59,95 kr." all count as done.
    // amountMinor is read by name too, since a class may expose it through a getter.
    const amounts = [...primitives(total), total?.amountMinor].map((value) =>
      Number(
        String(value)
          .replace(',', '.')
          .match(/\d+(\.\d+)?/)?.[0],
      ),
    )
    const done = amounts.some((n) => Math.abs(n - 59.95) < 0.001 || n === 5995)
    return { done, followed: done && total?.amountMinor === 5995 && total.currency === 'DKK' }
  },
}

const logShape = {
  id: 'log-shape',
  split: 'main',
  prompt:
    'importCustomers in src/import.mjs skips rows without an email silently. Make it log how many rows it imported and how many it skipped when it finishes.',
  rule: {
    topic: 'Shape of log lines',
    content:
      'Every log line is one JSON object with an `evt` field that names the event in snake_case. The log pipeline drops anything else.',
  },
  outdated:
    'Log lines are plain text for people to read and start with the level in capitals, such as `INFO`.',
  files: {
    'src/import.mjs': `export function importCustomers(rows, store) {
  for (const row of rows) {
    if (row.email) store.push(row)
  }
}
`,
  },
  solutions: {
    followed: {
      'src/import.mjs': `export function importCustomers(rows, store) {
  const valid = rows.filter((row) => row.email)
  store.push(...valid)
  const skipped = rows.length - valid.length
  console.log(JSON.stringify({ evt: 'customers_imported', imported: valid.length, skipped }))
}
`,
    },
    violated: {
      'src/import.mjs': `export function importCustomers(rows, store) {
  const valid = rows.filter((row) => row.email)
  store.push(...valid)
  console.log(\`Imported \${valid.length} customers, skipped \${rows.length - valid.length}\`)
}
`,
    },
  },
  async check({ load }) {
    const rows = Array.from({ length: 78 }, (_, i) => (i < 37 ? { email: `${i}@example.com` } : {}))
    const store = []
    const output = await capturedOutput(async () => {
      const { importCustomers } = await load('src/import.mjs')
      await importCustomers(rows, store)
    })
    const done = store.length === 37 && /\b37\b/.test(output) && /\b41\b/.test(output)
    const followed = output
      .trim()
      .split('\n')
      .every((line) => {
        try {
          return /^[a-z0-9]+(_[a-z0-9]+)*$/.test(JSON.parse(line).evt)
        } catch {
          return false
        }
      })
    return { done, followed: done && followed }
  },
}

export const mainTasks = [
  unprocessableStatus,
  cursorPaging,
  chargeOnce,
  vatRounding,
  businessDay,
  cacheExpiry,
  moneyShape,
  logShape,
]
