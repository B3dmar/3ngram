// SPDX-License-Identifier: Apache-2.0
// ThreengramClient — a thin typed client over the EXISTING REST /api/v1 surface
// (apps/server/src/rest/router.ts; docs/concepts/architecture.mdx "one core, N transports"). It is a
// client of REST, NOT of packages/core (layering apps -> core -> db is upheld:
// the SDK never imports core/db). EVERY input/output type comes from
// @3ngram/schema — the SDK invents NO shape, so the single validation boundary
// (hard rule 2) holds across MCP, REST, and SDK alike.
//
// AUTH: REST is the C3 API-key chain (NOT OAuth bearer), so the configured
// `apiKey` rides as the `X-API-Key` header on EVERY request. Config is EXPLICIT
// only — no env/flag fallback (that is the CLI's job, Track C).
//
// TRANSPORT: the Node 20+ global `fetch` — NO HTTP dependency is added. A non-2xx
// response becomes a ThreengramApiError (.status + .reason from the `{ error }`
// body); a fetch rejection becomes a ThreengramNetworkError.
import type {
  CommitmentStatus,
  FactsQueryArgsV2,
  FactsToolOutputV2,
  RememberToolArgsV2,
  RememberToolOutputV2,
  ResolveToolOutput,
  RestErrorResponse,
  ReviseDispositionKind,
  ReviseDispositionOutput,
  ReviseToolOutput,
  ReviseToolOutputV2,
  ReviseToolRequestArgs,
  SearchQueryV2Args,
  SearchRestResponseV2,
} from '@3ngram/schema'
import { factsQueryInputV2Schema, restErrorResponseSchema } from '@3ngram/schema'
import { ThreengramApiError, ThreengramNetworkError, ThreengramValidationError } from './errors.js'

/** Explicit client configuration. No env/flag fallback — the caller supplies both. */
export interface ThreengramClientConfig {
  /** REST origin, e.g. `https://api.example.com` (no trailing `/api/v1`). */
  baseUrl: string
  /** API key sent as the `X-API-Key` header on every request (C3 key chain). */
  apiKey: string
}

/**
 * Search options: everything except `query` from the wider, caller-side
 * {@link SearchQueryV2Args} (server-defaulted `limit` stays optional for callers).
 */
export type SearchOptions = Omit<SearchQueryV2Args, 'query'>

/**
 * Revise body: the successor write, move or disposition WITHOUT the target id.
 * The target is the URL arg of {@link ThreengramClient.revise}, and the REST
 * router overwrites any body `predecessorId`/`memoryIds` with the path id anyway
 * ("the URL wins"), so requiring it in the body would be redundant. Over REST a
 * disposition therefore acts on that one memory; the MCP tool takes a batch.
 */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never
export type ReviseBody = DistributiveOmit<ReviseToolRequestArgs, 'predecessorId' | 'memoryIds'>
/** A disposition body (issue #217): `kind` plus the optional sessionRunId. */
export type ReviseDispositionBody = Extract<ReviseBody, { kind: ReviseDispositionKind }>

/** The `fetch` surface the client depends on — injectable for tests (no network). */
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>

/** Strip trailing path separators in linear time for arbitrary caller input. */
function stripTrailingSlashes(value: string): string {
  let end = value.length
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--
  return value.slice(0, end)
}

/**
 * Typed client over REST `/api/v1`. Five methods mirror the routes 1:1; every
 * argument and return type is sourced from @3ngram/schema.
 */
export class ThreengramClient {
  readonly #baseUrl: string
  readonly #apiKey: string
  readonly #fetch: FetchLike

  constructor(config: ThreengramClientConfig, fetchImpl?: FetchLike) {
    this.#baseUrl = stripTrailingSlashes(config.baseUrl)
    this.#apiKey = config.apiKey
    this.#fetch = fetchImpl ?? ((input, init) => fetch(input, init))
  }

  /** POST /api/v1/memories — write a memory (commitmentId present only for commitments). */
  remember(input: RememberToolArgsV2): Promise<RememberToolOutputV2> {
    return this.#send<RememberToolOutputV2>('POST', '/api/v1/memories', input)
  }

  /** POST /api/v1/search — semantic search over the wider query+filters body. */
  search(query: string, opts?: SearchOptions): Promise<SearchRestResponseV2> {
    const body: SearchQueryV2Args = { query, ...opts }
    return this.#send<SearchRestResponseV2>('POST', '/api/v1/search', body)
  }

  /**
   * GET /api/v1/facts — currently-valid facts; filters ride as the querystring.
   * `range: { from, to }` reads a valid-time window instead (superseded
   * generations inside it included); it is exclusive with `asOf`. Malformed
   * filters (an empty `asOf`, a bad `range`, an unknown key) reject here, before
   * any request, because a dropped bound would answer live-only with a 200.
   */
  getFacts(filters?: FactsQueryArgsV2): Promise<FactsToolOutputV2> {
    try {
      // The same boundary the server parses with (hard rule 2); output discarded.
      if (filters !== undefined) factsQueryInputV2Schema.parse(filters)
      return this.#send<FactsToolOutputV2>('GET', `/api/v1/facts${factsQuery(filters)}`)
    } catch (err) {
      return Promise.reject(asValidationError(err))
    }
  }

  /**
   * POST /api/v1/memories/:id/revise — supersede a predecessor with a successor
   * write, refile it (`kind: 'move'`), or archive it (`kind: 'archive'`, which
   * answers with the per-id outcome instead of a memory).
   * `predecessorId` is the path arg ONLY; it is merged into the body internally
   * (the REST router does the same — "the URL wins", router.ts), so callers never
   * duplicate it in {@link ReviseBody}.
   */
  revise(predecessorId: string, input: ReviseDispositionBody): Promise<ReviseDispositionOutput>
  revise(
    predecessorId: string,
    input: Exclude<ReviseBody, ReviseDispositionBody>,
  ): Promise<ReviseToolOutput>
  // A caller holding the whole `ReviseBody` union gets the whole output union.
  revise(predecessorId: string, input: ReviseBody): Promise<ReviseToolOutputV2>
  revise(predecessorId: string, input: ReviseBody): Promise<ReviseToolOutputV2> {
    const path = `/api/v1/memories/${encodeURIComponent(predecessorId)}/revise`
    return this.#send<ReviseToolOutputV2>('POST', path, { ...input, predecessorId })
  }

  /**
   * POST /api/v1/memories/:id/resolve — transition the commitment riding a memory.
   * `opts.reason` (issue #234) is optional evidence for this transition, e.g.
   * "PR #123" (trimmed, 1-500 chars); it is stored on the commitment, replaced
   * by the next transition, and rejected (400 invalid_input) for a blocker.
   */
  resolve(
    memoryId: string,
    status: CommitmentStatus,
    opts?: { sessionRunId?: string | null; reason?: string },
  ): Promise<ResolveToolOutput> {
    const path = `/api/v1/memories/${encodeURIComponent(memoryId)}/resolve`
    return this.#send<ResolveToolOutput>('POST', path, { status, ...opts })
  }

  /** Issue one request: attach the key header, body, and map both failure shapes. */
  async #send<T>(method: string, path: string, body?: unknown): Promise<T> {
    const init: RequestInit = {
      method,
      headers: {
        'X-API-Key': this.#apiKey,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }
    const response = await this.#dispatch(`${this.#baseUrl}${path}`, init)
    if (!response.ok) {
      const failure = await errorOf(response)
      throw new ThreengramApiError(response.status, failure.error, failure.detail)
    }
    return (await response.json()) as T
  }

  /** Run the injected fetch; a transport rejection becomes a ThreengramNetworkError. */
  async #dispatch(url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.#fetch(url, init)
    } catch (cause) {
      throw new ThreengramNetworkError('3ngram REST transport failed', cause)
    }
  }
}

/** Parse the stable error body; fall back safely when a nonconforming peer responds. */
async function errorOf(response: Response): Promise<RestErrorResponse> {
  try {
    const parsed = restErrorResponseSchema.safeParse(await response.json())
    return parsed.success ? parsed.data : { error: 'unknown' }
  } catch {
    return { error: 'unknown' }
  }
}

/** A schema rejection (a ZodError, by shape) as the SDK's own error class; anything else as is. */
function asValidationError(err: unknown): unknown {
  const issues = (err as { issues?: unknown } | null)?.issues
  if (!Array.isArray(issues)) return err
  return new ThreengramValidationError(
    issues.map((i: { path?: PropertyKey[]; message?: unknown }) => ({
      path: i.path ?? [],
      message: String(i.message),
    })),
  )
}

/** Build the `/api/v1/facts` querystring — subject/predicate/limit + FLAT asOf and range coords. */
function factsQuery(filters: FactsQueryArgsV2 | undefined): string {
  if (filters === undefined) return ''
  const params = new URLSearchParams()
  if (filters.subject !== undefined) params.set('subject', filters.subject)
  if (filters.predicate !== undefined) params.set('predicate', filters.predicate)
  if (filters.limit !== undefined) params.set('limit', String(filters.limit))
  if (filters.asOf?.validAt !== undefined) params.set('validAt', filters.asOf.validAt)
  if (filters.asOf?.asKnownAt !== undefined) params.set('asKnownAt', filters.asOf.asKnownAt)
  if (filters.range?.from !== undefined) params.set('from', filters.range.from)
  if (filters.range?.to !== undefined) params.set('to', filters.range.to)
  const query = params.toString()
  return query === '' ? '' : `?${query}`
}
