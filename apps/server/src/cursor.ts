// SPDX-License-Identifier: Apache-2.0
// Node-side opaque encode/decode for the search frozen-ordering cursor,
// SHARED by the REST dashboard route (rest/router.ts) and the MCP search tool.
// The payload SHAPE (cursorPayloadSchema) is the shared contract in
// @3ngram/schema; the base64url serialization lives here so the schema package
// stays dependency-light (zod only — no @types/node for Buffer). Clients treat
// the token as opaque and never decode it (see lib/search/api.ts).
import { createHash } from 'node:crypto'
import {
  type CursorPayload,
  cursorPayloadSchema,
  legacyCursorPayloadSchema,
  type ProposalsCursorPayload,
  proposalsCursorPayloadSchema,
} from '@3ngram/schema'
import { isPackedCursor, packCursor, unpackCursor } from './cursor-packed.js'

/**
 * Serialize a cursor payload to an opaque base64url token. The relevance cursor
 * is packed binary (cursor-packed.ts); the other cursors are small and stay JSON,
 * as does a fingerprint-less v2 shape, which no transport mints.
 */
export function encodeCursor(payload: CursorPayload | ProposalsCursorPayload): string {
  if (payload.v === 2 && payload.fp !== undefined) return packCursor({ ...payload, fp: payload.fp })
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

/** The unvalidated payload of a token, or `undefined` when it cannot be read. */
function readToken(token: string): unknown {
  if (isPackedCursor(token)) return unpackCursor(token)
  try {
    return JSON.parse(Buffer.from(token, 'base64url').toString('utf8'))
  } catch {
    return undefined
  }
}

/**
 * Decode + validate an opaque cursor token back to its payload. Accepts the
 * packed relevance form and the JSON forms, including pre-deploy JSON v2.
 *
 * Returns `undefined` for a legacy v1 keyset cursor (`{ s, id }`) minted before
 * the v2 deploy — the caller restarts at page 1 rather than erroring
 * mid-session across the deploy boundary. A genuinely malformed token (bad
 * base64/JSON, or a shape that is neither v2 nor v1) throws a ZodError, which
 * the transport maps to a validation failure (mapRestError -> 400 on REST) — a
 * forged or garbled cursor is client input, never a server crash.
 */
export function decodeCursor(token: string): CursorPayload | undefined {
  const json = readToken(token)
  const v2 = cursorPayloadSchema.safeParse(json)
  if (v2.success) return v2.data
  if (legacyCursorPayloadSchema.safeParse(json).success) return undefined
  // Neither v2 nor a recognized legacy cursor → malformed client input (400).
  return cursorPayloadSchema.parse(json)
}

/**
 * A continuation cursor replayed against a DIFFERENT query/filter set than the
 * one that issued it. Typed invalid-input (client mistake): mapped to 400 on
 * REST (mapRestError) / invalid_input on MCP — NEVER silently paging the
 * frozen ids of the old search under the new query. The message carries no
 * query text (hard rule 6).
 */
export class CursorQueryMismatchError extends Error {
  constructor(
    message = 'cursor was issued for a different query — omit the cursor to start a new search',
  ) {
    super(message)
    this.name = 'CursorQueryMismatchError'
  }
}

/**
 * Canonicalize a filter value for hashing: Dates → ISO strings, object keys
 * sorted, `undefined` entries dropped (an absent filter and an omitted one are
 * the same filter set), and primitive arrays sorted (the only array-valued
 * filter, `memoryTypes`, is an OR-SET — order is not semantic).
 */
function canonicalize(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString()
  if (Array.isArray(value)) {
    const items = value.map(canonicalize)
    return items.every((item) => typeof item === 'string') ? [...(items as string[])].sort() : items
  }
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, entry]) => entry !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [key, canonicalize(entry)]),
    )
  }
  return value
}

/**
 * Short stable fingerprint of a search: sha256 over the POST-PARSE query text
 * EXACTLY as given plus the canonicalized effective filter set, truncated to 16 hex
 * chars (64 bits — collision-safe for a mismatch GUARD, not an identifier).
 *
 * NO normalization of the query happens here — deliberately. Both transports
 * call this with the schema-PARSED query, and both query schemas `.trim()` at
 * the one validation boundary (searchQueryV3Schema via searchInputSchema for
 * the MCP tool; dashboardSearchQuerySchema for the REST route), so edge
 * whitespace is already gone by the time the text reaches core OR this hash.
 * Core then embeds that same post-parse text verbatim: the fingerprint hashes
 * EXACTLY what retrieval sees, and a second trim here could only ever DIVERGE
 * from embedding semantics, never align them. Inner whitespace and case
 * change the embedding — "find\nme" and "find me" are DIFFERENT searches and
 * must not fingerprint-collide (collapsing would let a changed query silently
 * reuse the old frozen ordering).
 *
 * `effectiveScope` lets policy-aware callers bind a defaulted scope even when
 * it was absent from the caller's filters. `scopeAppliedByPolicy` additionally
 * distinguishes that default from an explicit caller scope with the same
 * value. The discriminator is appended only when true so fingerprints minted
 * for explicit/no-policy searches before this binding remain compatible;
 * pre-binding policy-default cursors fail closed.
 *
 * Issuance freezes it into the cursor (`fp`); continuation recomputes it from
 * the CURRENT request and verifies via {@link decodeSearchCursor}. The query
 * text itself never leaves this function (hard rule 6: hash only).
 */
export function searchFingerprint(
  query: string,
  filters: Record<string, unknown>,
  effectiveScope?: string,
  scopeAppliedByPolicy = false,
): string {
  const boundFilters =
    effectiveScope === undefined ? filters : { ...filters, scope: effectiveScope }
  const canonicalFilters = JSON.stringify(canonicalize(boundFilters))
  const policyProvenance = scopeAppliedByPolicy ? '\npolicy-scope:applied' : ''
  return createHash('sha256')
    .update(`${query}\n${canonicalFilters}${policyProvenance}`)
    .digest('hex')
    .slice(0, 16)
}

/**
 * Decode a search continuation token AND bind it to the current search:
 * {@link decodeCursor} semantics, plus — when the payload carries a
 * fingerprint — verification against the fingerprint of the CURRENT
 * query/filters, throwing {@link CursorQueryMismatchError} on mismatch.
 *
 * COMPATIBILITY (verify-when-present): a fingerprint-less v2 cursor minted
 * before `fp` existed decodes fine and is NOT rejected — verification applies
 * only to cursors that carry the binding. Both transports (REST dashboard
 * route and the MCP search tool) parse continuations through THIS entry point
 * so the binding cannot drift per transport.
 */
export function decodeSearchCursor(token: string, fingerprint: string): CursorPayload | undefined {
  const payload = decodeCursor(token)
  if (payload?.fp !== undefined && payload.fp !== fingerprint) {
    throw new CursorQueryMismatchError()
  }
  return payload
}

// ---------------------------------------------------------------------------
// Proposals review cursor (issue #320) — a SIBLING codec, not a search variant:
// decodeCursor above parses only the search union, so a proposals token can
// never decode as a search continuation (or the reverse).
// ---------------------------------------------------------------------------

/** A position in the merged proposal order (structurally core's ProposalPosition). */
export interface ProposalsCursorPosition {
  createdAt: string
  id: string
}

/**
 * What a proposals walk is bound to. `surface` + `kinds` keep an MCP (edge +
 * fact) cursor from continuing a REST (edge-only) walk and vice versa; `status`
 * is the filter the walk was started with; `tenant` is the authenticated user
 * id — HASHED into the fingerprint only, so another tenant's cursor fails the
 * check while the caller-visible token never carries the id itself.
 */
export interface ProposalsCursorBinding {
  surface: 'mcp' | 'rest'
  kinds: readonly string[]
  status: string | undefined
  tenant: string
}

/** Short stable fingerprint of a proposals walk (sha256, 16 hex — a mismatch guard). */
export function proposalsFingerprint(binding: ProposalsCursorBinding): string {
  const canonical = JSON.stringify(canonicalize({ ...binding, order: 'created_at_desc' }))
  return createHash('sha256').update(`proposals\n${canonical}`).digest('hex').slice(0, 16)
}

/** Mint the opaque continuation token for a proposals walk. */
export function encodeProposalsCursor(position: ProposalsCursorPosition, fp: string): string {
  return encodeCursor({
    v: 4,
    kind: 'proposals',
    createdAt: position.createdAt,
    id: position.id,
    fp,
  })
}

/**
 * Decode a proposals continuation token AND bind it to the current walk.
 * Garbled base64/JSON or a shape other than the v4 proposals payload throws a
 * ZodError (invalid input: 400 on REST, invalid_input on MCP) — never a silent
 * page-1 restart, which would let an auditor believe a partial walk completed.
 * A well-formed token minted for a different surface, status filter, or tenant
 * throws {@link CursorQueryMismatchError}. Neither error carries the token.
 */
export function decodeProposalsCursor(token: string, fingerprint: string): ProposalsCursorPosition {
  let json: unknown
  try {
    json = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'))
  } catch {
    json = undefined
  }
  const payload = proposalsCursorPayloadSchema.parse(json)
  if (payload.fp !== fingerprint) {
    throw new CursorQueryMismatchError(
      'cursor was issued for a different proposals listing — omit the cursor to start a new walk',
    )
  }
  return { createdAt: payload.createdAt, id: payload.id }
}
