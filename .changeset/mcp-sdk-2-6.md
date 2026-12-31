---
"@3ngram/server": patch
---

Update the MCP SDK: `@modelcontextprotocol/server` 2.4.0 to 2.6.0 and `@modelcontextprotocol/node` 2.1.2 to 2.1.3. A request to a standard MCP method with invalid params now gets JSON-RPC error `-32602` (Invalid params) instead of `-32603` (Internal error), as the protocol specifies. The message now starts with `Invalid params for <method>:`. On protocol versions before 2026-07-28, a `requestState` that is not a string is ignored instead of refused; the server does not read that field.
