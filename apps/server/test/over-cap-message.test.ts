// SPDX-License-Identifier: Apache-2.0
// #454: an over-cap write names the field, its trimmed length, the cap and the
// overshoot — over the real MCP transport (where the SDK formats the Zod issue)
// and over REST. The message is defined once in packages/schema (hard rule 2).

import { Client as McpClient, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import type { AuthInfo } from '@modelcontextprotocol/server'
import { afterEach, describe, expect, it } from 'vitest'
import { createMcpProtocolHandler } from '../src/routes/mcp.js'

const authInfo: AuthInfo = {
  token: 'over-cap-token',
  clientId: 'over-cap-client',
  scopes: ['memory:read', 'memory:write'],
  expiresAt: 2_000_000_000,
  resource: new URL('https://api.3ngram.test/mcp'),
  extra: { userId: '11111111-1111-1111-1111-111111111111' },
}

const clients: McpClient[] = []
const handlers: ReturnType<typeof createMcpProtocolHandler>[] = []

async function connect(): Promise<McpClient> {
  const handler = createMcpProtocolHandler({ gateway: undefined })
  handlers.push(handler)
  const transport = new StreamableHTTPClientTransport(new URL('http://test.local/mcp'), {
    fetch: (url, init) => handler.fetch(new Request(url, init), { authInfo }),
  })
  const client = new McpClient({ name: 'over-cap', version: '0.0.0' })
  clients.push(client)
  await client.connect(transport)
  return client
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()))
  await Promise.all(handlers.splice(0).map((handler) => handler.close()))
})

/** The refusal text, whether the SDK throws it or returns it as an isError result. */
async function refusal(name: string, args: Record<string, unknown>): Promise<string> {
  const client = await connect()
  try {
    const result = await client.callTool({ name, arguments: args })
    expect(result.isError).toBe(true)
    const [first] = result.content as Array<{ type: string; text?: string }>
    return first?.text ?? ''
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
}

const CAP_TAIL = 'trim it or split it into separate remember calls'

describe('over-cap refusal over MCP (#454)', () => {
  it('remember: 2,600-character content', async () => {
    const text = await refusal('remember', {
      memoryType: 'note',
      topic: 't',
      content: 'a'.repeat(2600),
    })
    expect(text).toBe(
      `Input validation error: Invalid arguments for tool remember: content: content is 2,600 characters, 600 over the 2,000 cap; ${CAP_TAIL}`,
    )
  })

  it('remember: length is counted after trim', async () => {
    const text = await refusal('remember', {
      memoryType: 'note',
      topic: 't',
      content: `  ${'a'.repeat(2001)}  `,
    })
    expect(text).toContain('content is 2,001 characters, 1 over the 2,000 cap')
  })

  it('remember: an over-cap fact value', async () => {
    const text = await refusal('remember', {
      memoryType: 'fact',
      topic: 't',
      content: 'c',
      facts: [{ subject: 's', predicate: 'p', value: 'v'.repeat(2137) }],
    })
    expect(text).toContain(
      'fact value is 2,137 characters, 137 over the 2,000 cap; shorten it, or move the detail into content',
    )
  })

  it('remember: length is in characters, not UTF-16 units', async () => {
    const text = await refusal('remember', {
      memoryType: 'note',
      topic: 't',
      content: '😀'.repeat(2001),
    })
    expect(text).toContain('content is 2,001 characters, 1 over the 2,000 cap')
  })

  it('revise: 2,167-character content', async () => {
    const text = await refusal('revise', {
      predecessorId: '22222222-2222-4222-8222-222222222222',
      memoryType: 'note',
      topic: 't',
      content: 'a'.repeat(2167),
    })
    expect(text).toContain('content is 2,167 characters, 167 over the 2,000 cap')
  })

  it.each([
    ['a missing topic', { memoryType: 'note' }],
    ['an invalid memoryType', { memoryType: 'nope', topic: 't' }],
    ['an invalid edgeIntent', { memoryType: 'note', topic: 't', edgeIntent: 'extends' }],
  ])('revise: the message survives %s (#704)', async (_label, fields) => {
    const text = await refusal('revise', {
      predecessorId: '22222222-2222-4222-8222-222222222222',
      content: 'a'.repeat(2167),
      ...fields,
    })
    expect(text).toContain('content is 2,167 characters, 167 over the 2,000 cap')
  })
})
