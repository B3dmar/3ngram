// SPDX-License-Identifier: Apache-2.0
// Integration — `archivedMatches` (issue #607) on the wire: MCP `search` and
// REST `POST /api/v1/search` report it on the first ranked page only.
import type { Server } from 'node:http'
import { resetEnvCache } from '@3ngram/config'
import { createFakeGateway } from '@3ngram/llm'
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

let server: Server
let client: McpClient
let baseUrl: string
let token: string

async function call(args: Record<string, unknown>) {
  const result = (await client.callTool({ name: 'search', arguments: args })) as CallToolResult
  expect(result.isError).toBeFalsy()
  return result.structuredContent as Record<string, unknown>
}

beforeAll(async () => {
  process.env.BASE_URL = TEST_BASE_URL
  process.env.OAUTH_JWKS = TEST_JWKS
  resetEnvCache()
  const userId = await seedUser(`archived-matches-${crypto.randomUUID()}@test.local`)
  for (const [topic, status] of [
    ['zebra one', 'active'],
    ['zebra two', 'active'],
    ['zebra gone', 'archived'],
  ]) {
    await ownerPool.query(
      `INSERT INTO memories (user_id, memory_type, topic, content, scope, status, content_hash)
       VALUES ($1, 'note', $2, $2, 'work', $3, encode(sha256($4::bytea), 'hex'))`,
      [userId, topic, status, topic],
    )
  }
  token = await mintAccessToken(ownerPool, await ensureTestClient(ownerPool), userId)
  server = createTestApp({ gateway: createFakeGateway() }).listen(0, '127.0.0.1')
  await new Promise<void>((resolve) => server.once('listening', resolve))
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  client = new McpClient({ name: 'archived-matches-int-test', version: '0.0.0' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  )
})

afterAll(async () => {
  await client.close()
  await new Promise((resolve) => server.close(resolve))
  delete process.env.BASE_URL
  delete process.env.OAUTH_JWKS
  resetEnvCache()
  await closePools()
})

describe('archivedMatches on the wire (#607)', () => {
  it('MCP search reports it on the first ranked page only', async () => {
    const first = await call({ query: 'zebra', limit: 1 })
    expect(first.archivedMatches).toEqual({ count: 1, capped: false })
    const second = await call({ query: 'zebra', limit: 1, cursor: first.nextCursor })
    expect(second).not.toHaveProperty('archivedMatches')
    const listed = await call({ order: 'chronological', scope: 'work' })
    expect(listed).not.toHaveProperty('archivedMatches')
    const filtered = await call({ query: 'zebra', status: 'archived' })
    expect(filtered).not.toHaveProperty('archivedMatches')
  })
})
