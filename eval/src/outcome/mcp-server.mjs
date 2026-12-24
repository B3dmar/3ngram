// SPDX-License-Identifier: Apache-2.0
// The product's MCP server over stdio, bound to one seeded account. Same tools, descriptions and
// instructions as production; only the transport and the sign-in differ.
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { assertLocalDatabase, gatewayFromEnv } from './memory.mjs'

assertLocalDatabase()
const userId = process.env.OUTCOME_USER_ID
if (!userId) throw new Error('OUTCOME_USER_ID is not set')

// The MCP SDK and the server's build belong to apps/server, so resolve them from there.
const serverDir = join(dirname(fileURLToPath(import.meta.url)), '../../../apps/server')
const requireFromServer = createRequire(join(serverDir, 'package.json'))
const load = (path) => import(pathToFileURL(path).href)
const { serveStdio } = await load(requireFromServer.resolve('@modelcontextprotocol/server/stdio'))
const { createMcpServer } = await load(join(serverDir, 'dist/mcp/server.js'))

const gateway = await gatewayFromEnv()
const scopes = ['memory:read', 'memory:write']
serveStdio(() => createMcpServer({ userId, scopes, gateway }))
