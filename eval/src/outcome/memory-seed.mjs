// SPDX-License-Identifier: Apache-2.0
// Child process: stores the decisions read from stdin in a new account, through the product's own
// write path, and prints the account's id. Errors name a cause, never a key or a text.
import { randomUUID } from 'node:crypto'
import { text } from 'node:stream/consumers'
import { assertLocalDatabase, gatewayFromEnv } from './memory.mjs'

const BATCH = 100
const AT_ONCE = 8

/** Embeds everything in batches first. The write path asks for one text at a time and gets it here. */
async function embeddedAhead(gateway, texts) {
  const known = new Map()
  for (let i = 0; i < texts.length; i += BATCH) {
    const batch = texts.slice(i, i + BATCH)
    const { embeddings, model } = await gateway.embed(batch, 'embed')
    batch.forEach((each, j) => {
      known.set(each, { embeddings: [embeddings[j]], usage: { inputTokens: 0 }, model })
    })
  }
  const embed = async (wanted, operation) =>
    (wanted.length === 1 && known.get(wanted[0])) || gateway.embed(wanted, operation)
  return { ...gateway, embed }
}

async function main() {
  assertLocalDatabase()
  const decisions = JSON.parse(await text(process.stdin))
  const { remember, revise } = await import('@3ngram/core')
  const { insertUser } = await import('@3ngram/db')
  const contents = decisions.map(({ content }) => content)
  const gateway = await embeddedAhead(await gatewayFromEnv(), contents)
  const { id: userId } = await insertUser(`outcome-${randomUUID()}@eval.local`, 'x')
  const ids = new Map() // content -> memory id

  async function store({ service = 'Harbor', topic, content, replaces }) {
    const input = { memoryType: 'decision', topic, content, project: service.toLowerCase() }
    const change = { predecessorId: ids.get(replaces?.content), edgeIntent: 'supersedes' }
    const written = replaces
      ? await revise(userId, { ...input, ...change }, 'system', { gateway })
      : await remember(userId, input, 'system', { gateway })
    ids.set(content, written.id)
    // Resolves false when the embedding failed. A memory without one can be missed by search,
    // which would read as the agent not finding the rule.
    if (!(await written.embed.settled)) throw new Error('a seeded memory was not embedded')
  }

  // Oldest first, a few at a time. A group ends before a rule whose outdated answer is in it.
  let group = []
  const flush = async () => {
    await Promise.all(group.map(store))
    group = []
  }
  for (const decision of decisions) {
    const waits = group.some(({ content }) => content === decision.replaces?.content)
    if (waits || group.length === AT_ONCE) await flush()
    group.push(decision)
  }
  await flush()
  process.stdout.write(userId)
}

main().then(
  () => process.exit(0), // the database pool would keep the process alive
  (error) => {
    // Only errors known to be safe to show: a database error can quote a text.
    const safe = error.name === 'GatewayRequestError' || error.constructor === Error
    process.stderr.write(safe ? error.message : `seeding failed: ${error.name}`)
    process.exit(1)
  },
)
