// SPDX-License-Identifier: Apache-2.0
// Integration — SEARCH_OUTSIDE_FILTER_HINT_ENABLED end to end (issue #768):
// env flag -> app -> real MCP transport -> runtime role. Ranking policy is
// covered in packages/core; this pins the flag wiring and the wire shape.
import type { Server } from 'node:http'
import { resetEnvCache } from '@3ngram/config'
import { createFakeGateway, type Gateway } from '@3ngram/llm'
import {
  type CallToolResult,
  Client as McpClient,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  closePools,
  ownerPool,
  seedUser,
} from '../../../../packages/db/test/integration/helpers.js'
import {
  ensureTestClient,
  mintAccessToken,
  TEST_BASE_URL,
  TEST_JWKS,
} from '../oauth-token-helper.js'
import { createTestApp } from '../test-app.js'

/** Unit vector whose cosine with the query vector is exactly `cosine`. */
function vectorAt(cosine: number): number[] {
  const vector = new Array<number>(1536).fill(0)
  vector[0] = cosine
  vector[1] = Math.sqrt(1 - cosine * cosine)
  return vector
}

const gateway: Gateway = {
  ...createFakeGateway(),
  embed: async (texts) => ({
    embeddings: texts.map(() => vectorAt(1)),
    model: 'fixed-vector',
    usage: { inputTokens: 1 },
  }),
}

let token: string

/** Boot the app under `flag`, run one `search` over HTTP, and shut it down. */
async function searchWithFlag(
  flag: 'true' | undefined,
  filters: Record<string, string>,
): Promise<CallToolResult> {
  if (flag === undefined) delete process.env.SEARCH_OUTSIDE_FILTER_HINT_ENABLED
  else process.env.SEARCH_OUTSIDE_FILTER_HINT_ENABLED = flag
  resetEnvCache()
  const server: Server = createTestApp({ gateway }).listen(0, '127.0.0.1')
  await new Promise<void>((resolve) => server.once('listening', resolve))
  const { port } = server.address() as { port: number }
  const client = new McpClient({ name: 'outside-filter-int-test', version: '0.0.0' })
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    )
    const args = { query: 'zebra yacht quilt', projection: 'full', ...filters }
    return (await client.callTool({ name: 'search', arguments: args })) as CallToolResult
  } finally {
    await client.close()
    await new Promise((resolve) => server.close(resolve))
  }
}

beforeAll(async () => {
  process.env.BASE_URL = TEST_BASE_URL
  process.env.OAUTH_JWKS = TEST_JWKS
  const userId = await seedUser(`outside-filter-mcp-${crypto.randomUUID()}@test.local`)
  for (const [type, topic, cosine, scope] of [
    ['commitment', 'weak commitment', 0.4, 'work'],
    ['note', 'strong work note', 0.8, 'work'],
    ['note', 'private note', 0.95, 'personal'],
  ] as const) {
    await ownerPool.query(
      `INSERT INTO memories (user_id, memory_type, topic, content, scope, content_hash, embedding)
       VALUES ($1, $2, $3, $3, $4, encode(sha256($5::bytea), 'hex'), $6::vector)`,
      [userId, type, topic, scope, topic, JSON.stringify(vectorAt(cosine))],
    )
  }
  token = await mintAccessToken(ownerPool, await ensureTestClient(ownerPool), userId)
})

afterAll(async () => {
  for (const key of ['BASE_URL', 'OAUTH_JWKS', 'SEARCH_OUTSIDE_FILTER_HINT_ENABLED']) {
    delete process.env[key]
  }
  resetEnvCache()
  await closePools()
})

describe('MCP search outsideFilter pointer (#768)', () => {
  const filters = { memoryType: 'commitment', scope: 'work' }

  it('is absent by default', async () => {
    const result = await searchWithFlag(undefined, filters)
    expect(result.structuredContent).toMatchObject({ hits: [{ topic: 'weak commitment' }] })
    expect(result.structuredContent).not.toHaveProperty('outsideFilter')
  })

  it('names the in-scope match without content when the flag is on', async () => {
    const result = await searchWithFlag('true', filters)
    expect(result.structuredContent).toMatchObject({
      count: 1,
      hits: [{ topic: 'weak commitment' }],
      outsideFilter: { topic: 'strong work note', memoryType: 'note', scope: 'work' },
    })
    expect(result.structuredContent?.outsideFilter).not.toHaveProperty('content')
  })

  it('is absent when only scope is filtered', async () => {
    const result = await searchWithFlag('true', { scope: 'work' })
    expect(result.structuredContent).toMatchObject({ count: 2 })
    expect(result.structuredContent).not.toHaveProperty('outsideFilter')
  })
})
