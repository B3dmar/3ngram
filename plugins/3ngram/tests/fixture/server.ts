// SPDX-License-Identifier: Apache-2.0

// The plugin's test instance: one local process that stands in for 3ngram.
//
//   node plugins/3ngram/tests/fixture/server.ts [--port N]
//
// It prints one line, `3ngram test instance: http://127.0.0.1:<port>`, and
// serves, on the loopback interface only:
//   - the REST calls `3ngram-hook` makes, for the account its X-API-Key names
//     (point the hook here with THREENGRAM_API_BASE);
//   - an MCP server per account, by URL: /a/mcp and /b/mcp;
//   - GET /_fixture/writes, the memory writes received so far, and
//     POST /_fixture/reset, which reseeds and empties that log.
// See README.md beside this file for the accounts, keys and seeded records.

import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import {
  briefingToolInputV3Schema,
  describeEnvironmentInputSchema,
  getMemoriesInputSchema,
  rememberToolInputV2Schema,
  resolveToolInputSchema,
  reviseToolRequestSchema,
  searchQueryV4Schema,
} from '@3ngram/schema'
import {
  type BriefingInput,
  briefing,
  describeEnvironment,
  getMemories,
  InputError,
} from './reads.ts'
import { handleRest } from './rest.ts'
import { type SearchInput, search } from './search.ts'
import { type Account, accountByKey, createStore, type Store } from './store.ts'
import {
  type RememberInput,
  type ResolveInput,
  type ReviseInput,
  remember,
  resolve,
  revise,
} from './writes.ts'

const TOOLS: unknown[] = JSON.parse(
  readFileSync(fileURLToPath(new URL('./tools.json', import.meta.url)), 'utf8'),
)
const MAX_BODY_BYTES = 1_048_576

type Args = Record<string, unknown>

type Parser = {
  safeParse: (value: unknown) => {
    success: boolean
    data?: unknown
    error?: { issues: { path: PropertyKey[]; message: string }[] }
  }
}

// Every tool's arguments are parsed with the input schema the hosted server
// registers for it (apps/server/src/mcp), so a call the hosted server would
// refuse is refused here too, before any read or write.
const INPUT_SCHEMAS: Record<string, Parser> = {
  describe_environment: describeEnvironmentInputSchema,
  briefing: briefingToolInputV3Schema,
  search: searchQueryV4Schema,
  get_memories: getMemoriesInputSchema,
  remember: rememberToolInputV2Schema,
  revise: reviseToolRequestSchema,
  resolve: resolveToolInputSchema,
}

function parsed(name: string, args: unknown): Args {
  const result = (INPUT_SCHEMAS[name] as Parser).safeParse(args)
  if (result.success) return result.data as Args
  const issues = (result.error?.issues ?? []).map(
    (i) => `${i.path.join('.') || '(root)'}: ${i.message}`,
  )
  throw new InputError(issues.join('; '))
}

const HANDLERS: Record<string, (store: Store, account: Account, args: Args) => object> = {
  describe_environment: (store, account) => describeEnvironment(store, account),
  briefing: (store, account, args) => briefing(store, account, args as unknown as BriefingInput),
  search: (_store, account, args) => search(account, args as SearchInput),
  get_memories: (_store, account, args) => getMemories(account, (args.ids as string[]) ?? []),
  remember: (store, account, args) => remember(store, account, args as unknown as RememberInput),
  revise: (store, account, args) => revise(store, account, args as ReviseInput),
  resolve: (store, account, args) => resolve(store, account, args as unknown as ResolveInput),
}

type RpcRequest = { jsonrpc: '2.0'; id?: number | string; method: string; params?: Args }

function toolCall(store: Store, account: Account, params: Args): object {
  const handler = HANDLERS[String(params.name)]
  if (!handler)
    return { isError: true, content: [{ type: 'text', text: `Unknown tool ${params.name}` }] }
  try {
    const args = parsed(String(params.name), params.arguments ?? {})
    const result = handler(store, account, args)
    return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }
  } catch (error) {
    if (!(error instanceof InputError)) throw error
    return { isError: true, content: [{ type: 'text', text: `Invalid input: ${error.message}` }] }
  }
}

function rpc(store: Store, account: Account, req: RpcRequest): object | undefined {
  if (req.id === undefined) return undefined // a notification: no answer
  const ok = (result: object) => ({ jsonrpc: '2.0', id: req.id, result })
  switch (req.method) {
    case 'initialize':
      return ok({
        protocolVersion: String(req.params?.protocolVersion ?? '2025-06-18'),
        capabilities: { tools: {} },
        serverInfo: { name: '3ngram-test-instance', version: 'test-instance' },
      })
    case 'ping':
      return ok({})
    case 'tools/list':
      return ok({ tools: TOOLS })
    case 'tools/call':
      return ok(toolCall(store, account, req.params ?? {}))
    default:
      return { jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Method not found' } }
  }
}

function send(res: ServerResponse, status: number, body?: unknown): void {
  if (body === undefined) {
    res.writeHead(status).end()
    return
  }
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > MAX_BODY_BYTES) throw new InputError('body too large')
    chunks.push(chunk as Buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  return text ? JSON.parse(text) : undefined
}

function mcp(store: Store, res: ServerResponse, method: string, key: string, body: unknown): void {
  const account = accountByKey(store, key)
  if (!account) return void send(res, 404, { error: 'not_found' })
  if (method !== 'POST') return void send(res, 405, { error: 'method_not_allowed' })
  const answer = Array.isArray(body)
    ? body.map((r) => rpc(store, account, r as RpcRequest)).filter(Boolean)
    : rpc(store, account, body as RpcRequest)
  if (answer === undefined || (Array.isArray(answer) && answer.length === 0))
    return void send(res, 202)
  send(res, 200, answer)
}

async function route(
  holder: { store: Store; now: Date },
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  const method = req.method ?? 'GET'
  const body = method === 'POST' ? await readBody(req) : undefined
  const mcpPath = /^\/([ab])\/mcp$/.exec(url.pathname)
  if (mcpPath) return mcp(holder.store, res, method, mcpPath[1] as string, body)
  if (url.pathname === '/_fixture/writes' && method === 'GET')
    return void send(res, 200, { writes: holder.store.writes })
  if (url.pathname === '/_fixture/reset' && method === 'POST') {
    holder.store = createStore(holder.now)
    return void send(res, 200, { reset: true })
  }
  const apiKey = req.headers['x-api-key']
  const reply = handleRest(
    holder.store,
    method,
    url,
    typeof apiKey === 'string' ? apiKey : undefined,
    body,
  )
  if (reply) return void send(res, reply.status, reply.body)
  send(res, 404, { error: 'not_found' })
}

export type TestInstance = { url: string; store: () => Store; close: () => Promise<void> }

/** Starts the test instance on the loopback interface. Port 0 picks a free one. */
export async function startTestInstance(port = 0, now = new Date()): Promise<TestInstance> {
  const holder = { store: createStore(now), now }
  const server: Server = createServer((req, res) => {
    route(holder, req, res).catch((error: unknown) => {
      const status = error instanceof InputError || error instanceof SyntaxError ? 400 : 500
      send(res, status, { error: status === 400 ? 'bad_request' : 'internal' })
    })
  })
  await new Promise<void>((done) => server.listen(port, '127.0.0.1', done))
  const { port: bound } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${bound}`,
    store: () => holder.store,
    close: () => new Promise<void>((done) => server.close(() => done())),
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const flag = process.argv.indexOf('--port')
  const port = flag === -1 ? 0 : Number(process.argv[flag + 1])
  const instance = await startTestInstance(port)
  process.stdout.write(`3ngram test instance: ${instance.url}\n`)
}
