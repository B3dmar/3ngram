// SPDX-License-Identifier: Apache-2.0
// Offline tests for the transport-cost advisory slice (#134 E-D). No network, no
// model: the slice runs purely over the two committed fixtures. These assert the
// DETERMINISTIC totals and — the load-bearing property — that the per-turn-vs-once
// accounting behaves: MCP's per-task total scales with the turn count (the standing
// tool-schema tax), while CLI/REST count their surface ONCE regardless of turns.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { encode } from 'gpt-tokenizer/encoding/o200k_base'

const here = dirname(fileURLToPath(import.meta.url))
const slice = join(here, '../src/transport-cost.mjs')

/** Run the slice with --json and parse its single-line machine summary. */
function runSlice() {
  const out = execFileSync('node', [slice, '--json'], { encoding: 'utf8' })
  return JSON.parse(out.trim())
}

/** Index the summary rows by transport for direct assertions. */
function rowsByTransport(summary) {
  return Object.fromEntries(summary.rows.map((r) => [r.transport, r]))
}

test('emits a deterministic machine summary for all three transports', () => {
  const a = runSlice()
  const b = runSlice()
  assert.deepEqual(a, b, 're-runs must be byte-identical (deterministic)')
  assert.equal(a.harness, 'transport-cost-advisory')
  assert.equal(a.tier, 'advisory')
  assert.equal(a.rows.length, 3)
  assert.deepEqual(a.rows.map((r) => r.transport).sort(), ['cli', 'mcp', 'rest'])
})

test('the per-turn-vs-once policy is explicit and drives the totals', () => {
  const summary = runSlice()
  const rows = rowsByTransport(summary)
  // MCP carries its surface EVERY turn; CLI/REST learn it once.
  assert.equal(rows.mcp.surfacePolicy, 'perTurn')
  assert.equal(rows.cli.surfacePolicy, 'once')
  assert.equal(rows.rest.surfacePolicy, 'once')
  assert.equal(summary.surfacePolicy.mcp, 'perTurn')
  assert.equal(summary.surfacePolicy.cli, 'once')
  assert.equal(summary.surfacePolicy.rest, 'once')
})

test('the deterministic per-task totals match the committed fixtures (both cost models)', () => {
  // The frozen numbers (turns=8, real SDK tools/list surface, cache read=0.1x
  // write=1.25x). Frozen on purpose: a fixture or accounting change MUST move
  // these totals in lockstep here, so THIS assertion is the only in-repo
  // citation of the measured totals — any prose stays citation-free and can
  // never silently drift from a fixture refresh (issue #58 item 3).
  const summary = runSlice()
  const rows = rowsByTransport(summary)
  assert.equal(summary.turnCount, 8)
  assert.equal(summary.cacheReadMultiplier, 0.1)
  assert.equal(summary.cacheWriteMultiplier, 1.25)
  assert.deepEqual(
    {
      mcp: [rows.mcp.surfaceTokens, rows.mcp.perTaskUncached, rows.mcp.perTaskCacheEffective],
      cli: [rows.cli.surfaceTokens, rows.cli.perTaskUncached, rows.cli.perTaskCacheEffective],
      rest: [rows.rest.surfaceTokens, rows.rest.perTaskUncached, rows.rest.perTaskCacheEffective],
    },
    {
      // MCP totals moved with the combined selector + retrieval-scope surface
      // (issues #46/#47): scope_project, set_retrieval_default, and the
      // appliedScope/retrievalScopePolicy output fields all ride tools/list;
      // precise recorded-range descriptions account for the final delta.
      // +13/+104/+26 (issue #71): the `remember` description now names the
      // scope_project includeUnscoped opt-in instead of asserting flatly that a
      // NULL-project memory never matches a project filter.
      // +263/+2104/+512 (freshness-gate regen): the committed fixture predated
      // per-tool ToolAnnotations (readOnlyHint/idempotentHint/openWorldHint) —
      // live on tools/list already, just never re-captured. A fresh regen picks
      // them up; the CI freshness gate (this PR) now catches this class of drift.
      // +66/+528/+129 (supersession visibility): the search tool's output
      // schema (both full and compact hit shapes) grew a `superseded: boolean`
      // field, plus a tool-description sentence naming it. Only MCP moves: its
      // per-tool tools/list surface tokenizes the REAL outputSchema (a standing
      // per-turn tax). REST's routes[].responseShape in
      // gen-transport-surfaces.mjs is a hand-maintained compact summary string,
      // not derived from the live Zod schema, and was not touched here — a
      // pre-existing approximation this change does not widen.
      // +693/+5544/+1352 mcp, +486/+486/+486 rest (structured facts on
      // `remember`): the optional `facts` array joins the tool input schema, so
      // it rides tools/list every MCP turn and the REST request surface once.
      // CLI is unchanged — it shells the same commands and never carries the
      // schema.
      // +3630/+29040/+7078 mcp (fact proposals in the review flow): the
      // review_proposals OUTPUT schema grows the fact-proposal record plus two
      // decision variants, and an output schema rides tools/list on every turn.
      // REST is unchanged — review_proposals has no REST route — and so is CLI.
      // +1432/+11456/+2792 (chronological list mode, issue #134): the search
      // tool's inputSchema grew from a single object to a 2-branch `anyOf`
      // union (relevance | chronological order, ADR-0011 "unions grow by
      // variant" — see packages/schema/src/search-list.ts's module comment
      // for why a single conditionally-optional field can't express this
      // under Zod 4's safeExtend), plus an `order` field and a longer tool
      // description. Only MCP moves — REST/CLI are untouched by this PR
      // (list mode is MCP-only this release). MEASURED on top of the
      // facts-write stack above (rebased, not arithmetically summed with it —
      // Track F's own precedent), so this delta is against THIS PR's actual
      // base, not an isolated pre-facts baseline.
      // MCP +702/+5616/+1369, REST +462/+462/+462 (get_facts range read, this
      // PR): get_facts gained the `range: {from?, to?}` input axis (a
      // half-open valid-time window superRefine-checked against asOf, plus
      // the same sub-millisecond precision bound the search recorded-range
      // fix applies to recordedAfter/recordedBefore) and `recordedAt` on
      // every returned fact — both transports' schemas widened, so both
      // surfaces grew. CLI is unaffected (the CLI facts command has no
      // --from/--to flags). MEASURED on the rebased tip (staging
      // post-chronological-list-mode), not summed on top of the prior delta
      // comments above — same "measured, not arithmetically summed"
      // precedent those comments themselves establish.
      // MCP +136/+1088/+266, REST +112/+112/+112 (pre-release review fixes,
      // this PR): three tool-facing descriptions changed. `search` now states
      // that `query` is relevance-only and REJECTED under chronological order
      // (which instead requires >=1 filter), replacing the old "query becomes
      // optional given a filter" sentence, and the chronological branch's own
      // `query` field description changed with it. Separately, the fact-write
      // `validFrom`/`validTo` fields gained descriptions advertising the
      // 3-fractional-digit precision cap (a custom refinement is invisible in
      // emitted JSON Schema, so the limit has to be stated in prose) — those
      // ride BOTH the MCP `remember`/`review_proposals` schemas and the REST
      // request surface, which is why REST moves too. CLI is unchanged: it
      // shells commands and carries no schema. MEASURED on this PR's actual
      // base (staging post-v1.4.0), not arithmetically summed with the deltas
      // above — the same precedent those comments establish.
      // MCP +33/+264/+64 (issue #166): debrief prompt description + optional
      // `project` argument ride prompts/list (standing MCP surface). REST/CLI
      // unchanged. MEASURED on this PR's actual base, not summed.
      // MCP +448/+3584/+873, REST +448/+448/+448 (native sessionRunId): optional
      // `sessionRunId` on remember/revise/resolve input schemas. MCP pays it
      // per turn on tools/list; REST pays the request-surface once. CLI
      // unchanged. MEASURED on this PR's actual base, not summed.
      // MCP +38/+304/+75, REST +38/+38/+38 (issue #222, revise inherits
      // filing): `scope`/`project`/`tags` on the revise input lose their
      // defaults and gain a one-line description each saying an omitted value
      // is inherited from the predecessor. The tool description is unchanged
      // (no embeddings regen). MCP pays it on tools/list per turn, REST on the
      // request surface once, CLI has no revise command. MEASURED on this
      // PR's actual base (staging post-v1.7.0 version bump), not summed.
      // MCP +198/+1584/+386 (issue #223, supersededBy on get_memories): every
      // item of the get_memories OUTPUT schema gains a nullable `{ id, edgeType }`
      // successor object, and an output schema rides tools/list every MCP turn.
      // REST and CLI are unchanged: REST's response shape is the hand-maintained
      // summary string (see the supersession-visibility note above) and the CLI
      // has no get_memories command. The tool description is unchanged (no
      // embeddings regen). MEASURED on this PR's actual base (staging
      // post-#222), not summed.
      // MCP +450/+3600/+877, REST +449/+449/+449 (issue #233, revise move
      // disposition): the revise input schema becomes a two-branch anyOf union
      // (move | successor), and the move branch's field descriptions ride with
      // it; MCP pays it on tools/list per turn, REST on the request surface once.
      // CLI has no revise command. The tool description is unchanged (no
      // embeddings regen). MEASURED on this PR's actual base (staging
      // post-#223), not summed.
      // MCP -77/-616/-150 (zod 4.4.3 -> 4.6.5): no schema or description
      // changed, only zod's JSON Schema emitter. A nullable primitive now
      // emits `type: [T, "null"]` instead of a two-branch `anyOf`, which
      // shrinks the tools/list surface MCP pays per turn. Date-time patterns
      // are unchanged because isoDateTime() keeps the zod 4.4.3 grammar, and
      // REST and CLI are unchanged. MEASURED on this PR's actual base
      // (staging 5edac14), not summed.
      // MCP +309/+2472/+603, REST +309/+309/+309 (issue #165, dueAt/owner on
      // the remember input): two optional commitment-only fields with their
      // descriptions ride the
      // remember input schema; MCP pays them on tools/list per turn, REST on the
      // request surface once. The CLI surface is unchanged. The tool
      // description is unchanged (no embeddings regen). MEASURED on this PR's
      // actual base (staging b1731b7), not summed.
      // MCP +352/+2816/+686, REST +20/+20/+20 (issue #235, write-scope
      // policy): the remember `scope` field drops its `personal` default for a
      // one-line description (omission now follows the tenant's write policy),
      // configure_scope gains the `set_write_default` input branch and the
      // `write_default_set` output branch, and describe_environment's output
      // gains `writeScopePolicy`. MCP pays all three on tools/list per turn;
      // REST only carries the remember request surface. CLI unchanged. No tool
      // description changed (no embeddings regen). MEASURED on this PR's actual
      // base (feat/165-commitment-due-dates), not summed.
      // MCP +170/+1360/+331 (issue #319): the search output hit gains
      // scope, nullable project, and optional commitmentStatus in both
      // projections. Descriptions are unchanged (no embeddings regen); REST
      // and CLI are unchanged. MEASURED on staging fee3bc9 (after #323 and #336), not summed.
      // MCP +154/+1232/+300 (issue #261, owner/scope/project on briefing
      // commitment items): three output fields ride the briefing output
      // schema, paid on tools/list per turn. REST and CLI request surfaces are
      // unchanged. The tool description is unchanged (no embeddings regen).
      // MEASURED on staging ab8b193, not summed.
      // MCP +194/+1552/+378 (issue #320, review_proposals pagination): the
      // list input gains an optional opaque `cursor` (with a field
      // description) and the list OUTPUT variant gains `counts`/`totals`
      // ({ edge, fact }), `hasMore` and `nextCursor`; both schemas ride
      // tools/list every MCP turn. The tool description is unchanged (no
      // embeddings regen). REST and CLI are unchanged: the REST surface does
      // not carry the proposals list and the CLI has no proposals command.
      // MEASURED on staging a21c604, not summed.
      // MCP +156/+1248/+304 (issue #321): describe_environment's output schema
      // gains the required `account: { id }` object (a uuid with its field
      // description) that MCP pays on tools/list per turn. The tool description
      // is unchanged (no embeddings regen); REST and CLI are unchanged.
      // MEASURED, not summed.
      // MCP +112/+896/+219 (issue #168): describe_environment's output schema
      // gains the required `facets: { scopes, projects }` inventory (the REST
      // facets element schemas plus two field descriptions). The new
      // threengram://facets resource rides resources/list, which surfaceTokens
      // does not count. Tool description unchanged; REST and CLI unchanged.
      // MEASURED, not summed.
      // MCP +72/+576/+140 (issue #168 review): the inline facets arrays gain
      // maxItems (MAX_INLINE_FACET_LABELS) and a required `truncated:
      // { scopes, projects }` object with its description. Tool description
      // unchanged; REST and CLI unchanged. MEASURED, not summed.
      // Re-measured after composing onto #235 (describe_environment V5 =
      // V4 + writeScopePolicy), re-measured on staging 0a6cdf3: the three deltas still hold.
      // MCP +74/+592/+145, REST +74/+74/+74 (issue #234): the resolve input
      // gains an optional, described `reason` (1-500 chars). MCP pays it on
      // tools/list per turn, REST on the resolve request surface once. CLI
      // unchanged. The tool description is unchanged (no embeddings regen).
      // MEASURED on staging 054315b, not summed.
      // MCP +622/+4976/+1213, REST +385/+385/+385 (issue #217, revise archive
      // disposition): the revise input union gains a third branch
      // (`kind: "archive"` + a bounded `memoryIds` batch, with field
      // descriptions) and the registered output becomes a two-branch union
      // that adds the per-id outcome list. MCP pays both on tools/list per
      // turn; REST pays the request body (URL id, so no memoryIds) and the
      // response once. CLI has no revise command. The tool description is
      // unchanged (no embeddings regen). MEASURED on staging
      // ac5469b, not summed.
      // MCP +42/+336/+82, REST +32/+32/+32 (issue #218, revise reaffirm
      // disposition): the `kind` enum gains `reaffirm` (one more description
      // sentence), the outcome enum `reaffirmed`, and the rejection enum
      // `archived`. Description unchanged (no embeddings regen); CLI
      // unchanged. MEASURED on #217's branch over staging ac5469b, not summed.
      // MCP +2573/+20584/+5018 (issue #229, resolution proposals): the
      // review_proposals output becomes V3 — `resolutionProposals` on the list
      // variant, a `resolution` key in counts/totals, and two decision variants
      // (`rejected_resolution`, `applied_resolution`). Input and description
      // unchanged (no embeddings regen); CLI and REST unchanged. MEASURED on
      // staging 0d32dd9 plus #349/#352/#354, not summed.
      // MCP +67/+536/+130, REST +67/+67/+67 (issue #369, single-valued facts):
      // the optional `cardinality` field and its description join the fact
      // write schema, which rides `remember` on tools/list every MCP turn and
      // the REST request surface once. CLI unchanged. MEASURED on staging
      // f917856, not summed.
      // MCP +2563/+20504/+4998 (forgetting pass, review_proposals V4): the output
      // grows `retentionProposals` on the list variant, a `retention` key in
      // counts/totals, and two decision variants (`rejected_retention`,
      // `applied_retention`). Input and description unchanged (no embeddings
      // regen); CLI and REST unchanged. MEASURED on staging 28bb31f, not summed.
      // MCP +10/+80/+20 (review_proposals description names all four kinds:
      // "Two kinds" -> "Four kinds", plus "; resolution proposals; and retention
      // proposals from the forgetting pass"). Embeddings regenerated for the
      // changed text; CLI and REST unchanged. MEASURED on staging 9d3ff21 plus
      // this change, not summed.
      // Explicitly unattributed native writes: nullable sessionRunId plus its
      // description adds 120 surface tokens to MCP and REST; CLI is unchanged.
      // +6755/+54040/+13172: bounded provenance output schema and include (#431).
      // MCP +743/+5944/+1449, REST +743/+743/+743 (issue #662): `doneWhen` on
      // remember, and `dueAt` plus `doneWhen` on revise, each with its
      // description and its UUID / date-time / URL patterns. Tool descriptions
      // unchanged (no embeddings regen); CLI unchanged. MEASURED on staging
      // 4c25173 plus #672 and this change, not summed.
      // MCP +88/+704/+171 (issue #662, reading doneWhen): briefing output V5
      // (doneWhen on commitment and overdue items) and get_memories output V2
      // (doneWhen beside commitmentStatus). Inputs and descriptions unchanged
      // (no embeddings regen); CLI and REST request surfaces unchanged.
      // MEASURED on pre-staging 0346c52 plus this change, not summed.
      // MCP +2758/+22064/+5378 (issue #662, review_proposals V5): the
      // resolution record becomes a union on `source` (closer | evidence) in
      // the list and both resolution decisions. Input and description
      // unchanged (no embeddings regen); CLI and REST unchanged. MEASURED on
      // pre-staging 17a87f2 plus this change, not summed.
      // MCP +350/+2800/+683 (issue #662, briefing V6): the briefing output
      // gains the required `pendingProposals` counts and an overdue item
      // `pendingResolution`. Input and description unchanged (no embeddings
      // regen); CLI and REST unchanged. MEASURED on pre-staging b7808d2 plus
      // this change, not summed.
      // MCP -65/-520/-127, REST -65/-65/-65 (#745, explicit sessionRunId):
      // `sessionRunIdField` drops the "Omit to attach the single leased-open
      // session..." sentence and aligns omission with null. Tool descriptions
      // unchanged (no embeddings regen); CLI runtime added `--session-run-id`
      // while CLI_SURFACE fixture stays unchanged. MEASURED on staging 9861d894.
      // +308/+2464/+601 (issue #768): the optional `outsideFilter` pointer on
      // the search output schema.
      // MCP +103/+824/+201, REST +103/+103/+103 (issue #436): `basis` and a
      // `confidence` description on the fact write schema of `remember`. Tool
      // descriptions unchanged (no embeddings regen); CLI unchanged.
      // MCP +177/+1416/+345, REST +9/+9/+9 (issue #437): `basis` and
      // `memoryId` on the get_facts output row. Tool descriptions unchanged
      // (no embeddings regen); CLI unchanged.
      // +119/+952/+232 (issue #607): the `search` output's archivedMatches field.
      mcp: [46626, 374824, 92737],
      cli: [333, 1236, 1236],
      rest: [5613, 6630, 6630],
    },
  )
})

test('MCP uncached per-task = surface * turns + op-io (per-turn tax scales with turns)', () => {
  const summary = runSlice()
  const rows = rowsByTransport(summary)
  const mcp = rows.mcp
  // The defining identity: MCP's surface rides in context every model turn (uncached).
  assert.equal(mcp.perTurnTokens, mcp.surfaceTokens)
  assert.equal(mcp.perTaskUncached, mcp.surfaceTokens * summary.turnCount + mcp.operationTokens)
  assert.ok(summary.turnCount > 1, 'a multi-turn session is needed to show the scaling')
})

test('caching strictly reduces the MCP per-task cost (cacheEffective < uncached)', () => {
  const summary = runSlice()
  const rows = rowsByTransport(summary)
  // Prompt caching bills later turns' surface at ~0.1x, so the cache-effective MCP
  // total must be strictly below the uncached worst case — and the saving is large.
  assert.ok(
    rows.mcp.perTaskCacheEffective < rows.mcp.perTaskUncached,
    'caching must lower the MCP per-task total',
  )
  // The cache-effective surface is the modeled first-write + cached reads, NOT
  // surface * turns.
  const r = summary.cacheReadMultiplier
  const w = summary.cacheWriteMultiplier
  const expectedSurface = Math.round(
    rows.mcp.surfaceTokens * w + rows.mcp.surfaceTokens * r * (summary.turnCount - 1),
  )
  assert.equal(rows.mcp.perTaskCacheEffective, expectedSurface + rows.mcp.operationTokens)
})

test('CLI/REST surface is once: cacheEffective == uncached (caching is a no-op)', () => {
  const summary = runSlice()
  const rows = rowsByTransport(summary)
  for (const transport of ['cli', 'rest']) {
    const row = rows[transport]
    assert.equal(row.perTurnTokens, 0, `${transport} has no per-turn surface tax`)
    // Learned once regardless of caching: both cost models are identical, and equal
    // surface + op-io (no turn factor).
    assert.equal(
      row.perTaskUncached,
      row.surfaceTokens + row.operationTokens,
      `${transport} surface is counted once, independent of turns`,
    )
    assert.equal(
      row.perTaskCacheEffective,
      row.perTaskUncached,
      `${transport} surface is learned once, so caching changes nothing`,
    )
  }
})

test('the per-turn tax makes MCP dominate CLI under both cost models', () => {
  const summary = runSlice()
  const rows = rowsByTransport(summary)
  // The headline finding survives caching: even the cache-effective MCP total is an
  // order of magnitude over CLI; the uncached worst case far more so.
  assert.ok(
    rows.mcp.perTaskUncached > rows.cli.perTaskUncached * 10,
    'uncached MCP per-task should be an order of magnitude over CLI',
  )
  assert.ok(
    rows.mcp.perTaskCacheEffective > rows.cli.perTaskCacheEffective * 10,
    'even cache-effective MCP per-task stays an order of magnitude over CLI',
  )
  // CLI is the leanest under both models (lightest surface + lightest envelope).
  assert.ok(rows.cli.perTaskUncached < rows.rest.perTaskUncached)
})

test('CLI fallback ops are counted on the fallback transport wire, not the prose', () => {
  // revise/resolve are not exposed by the v1 CLI; the agent falls back to REST.
  // The accounting must tokenize the REAL REST request+response on the CLI wire,
  // never the explanatory prose stub in cli.request (which would undercount CLI).
  const script = JSON.parse(
    readFileSync(join(here, '../fixtures/transport-task-script.json'), 'utf8'),
  )
  const fallbackOps = script.operations.filter((op) => op.transports.cli.fallbackTo)
  assert.ok(fallbackOps.length > 0, 'fixture must exercise the CLI fallback path')

  const proseTokens = fallbackOps.reduce((sum, op) => {
    const cli = op.transports.cli
    return sum + encode(cli.request).length + encode(JSON.stringify(cli.response)).length
  }, 0)
  const restWireTokens = fallbackOps.reduce((sum, op) => {
    const rest = op.transports.rest
    return (
      sum +
      encode(JSON.stringify(rest.request)).length +
      encode(JSON.stringify(rest.response)).length
    )
  }, 0)
  assert.notEqual(proseTokens, restWireTokens, 'prose stub differs from the real REST wire')

  // The summary's CLI op-io must reflect the REST wire for the fallback ops, so it
  // must exceed what the prose stub would have produced.
  const summary = runSlice()
  const cliOpIo = rowsByTransport(summary).cli.operationTokens
  const cliWithProse = cliOpIo - restWireTokens + proseTokens
  assert.ok(
    cliOpIo > cliWithProse,
    'CLI op-io must count the heavier REST fallback wire, not the prose stub',
  )
})

test('round-trips equal the operation count for every transport', () => {
  const summary = runSlice()
  const rows = rowsByTransport(summary)
  for (const transport of ['mcp', 'cli', 'rest']) {
    assert.equal(rows[transport].roundTrips, summary.turnCount)
  }
})

test('the MCP surface fixture is the REAL SDK tools/list + prompts/list (11 tools, 2 prompts)', () => {
  const surfaces = JSON.parse(
    readFileSync(join(here, '../fixtures/transport-surfaces.json'), 'utf8'),
  )
  assert.equal(surfaces.mcp.tools.length, 11, 'the v1 MCP surface is exactly 11 tools')
  const names = surfaces.mcp.tools.map((t) => t.name)
  assert.deepEqual(
    names.sort(),
    [
      'briefing',
      'configure_scope',
      'describe_environment',
      'get_facts',
      'get_memories',
      'handoff',
      'remember',
      'resolve',
      'review_proposals',
      'search',
      'revise',
    ].sort(),
  )
  // The captured payload is the SDK's own tools/list serialization, so each tool
  // carries the SDK-shaped fields a host receives — name + title + description +
  // JSON-Schema'd input + output (NOT a hand-rolled subset).
  for (const tool of surfaces.mcp.tools) {
    assert.equal(typeof tool.name, 'string')
    assert.equal(typeof tool.title, 'string')
    assert.equal(typeof tool.description, 'string')
    assert.equal(typeof tool.inputSchema, 'object')
    assert.equal(typeof tool.outputSchema, 'object')
  }
  // prompts/list is part of the same standing MCP surface — the 2 code-defined
  // prompts (briefing, debrief) the SDK serves.
  assert.deepEqual(surfaces.mcp.prompts.map((p) => p.name).sort(), ['briefing', 'debrief'])
})

test('the MCP surface fixture covers resource templates and completions (additive sections)', () => {
  // Additive: transport-cost.mjs's surfaceTokens() only reads mcp.tools/prompts
  // and cli/rest, so these sections carry no per-task token cost — they exist so
  // the freshness gate (CI) covers the FULL MCP surface, not just tools/prompts.
  const surfaces = JSON.parse(
    readFileSync(join(here, '../fixtures/transport-surfaces.json'), 'utf8'),
  )
  // resources/templates/list: the one threengram://memory/{id} template
  // (apps/server/src/mcp/resources.ts), including its registration-time
  // cacheHint (never echoed on the wire; recovered by running the real
  // registerResources against a capturing stub — see gen-transport-surfaces.mjs).
  assert.equal(surfaces.mcp.resourceTemplates.length, 1)
  const memoryTemplate = surfaces.mcp.resourceTemplates[0]
  assert.equal(memoryTemplate.name, 'memory')
  assert.equal(memoryTemplate.uriTemplate, 'threengram://memory/{id}')
  assert.deepEqual(memoryTemplate.cacheHint, { ttlMs: 24 * 60 * 60_000, cacheScope: 'private' })

  // resources/list: exactly ONE fixed-uri resource, the threengram://facets
  // scope/project inventory (issue #168), cached private on a short TTL. The
  // memory template stays unlisted (no corpus enumeration).
  assert.deepEqual(
    surfaces.mcp.resources.map((r) => [r.name, r.uri]),
    [['facets', 'threengram://facets']],
  )
  assert.deepEqual(surfaces.mcp.resources[0].cacheHint, { ttlMs: 60_000, cacheScope: 'private' })

  // Completions coverage: which prompt args and resource-template URI variables
  // are wired to completable() (apps/server/src/mcp/completions.ts, resources.ts).
  // No `completions.tools`: the MCP completion protocol dispatches
  // completion/complete on ref/prompt or ref/resource only — there is no
  // ref/tool, so a tool argument can never be a completion target, and a
  // section that is `completable: false` for every tool arg by construction
  // would freeze a protocol fact, not a registry fact worth gating on.
  const { completions } = surfaces.mcp
  assert.ok(!('tools' in completions), 'completions must not carry a tools section')
  assert.deepEqual(completions.prompts.map((p) => p.name).sort(), ['briefing', 'debrief'])

  // debrief.scope and debrief.project, via facetCompleter — every other prompt
  // arg is not completable.
  const completablePromptArgs = completions.prompts.flatMap(({ name, args }) =>
    args.filter((arg) => arg.completable).map((arg) => `${name}.${arg.name}`),
  )
  assert.deepEqual(completablePromptArgs, ['debrief.project', 'debrief.scope'])

  // The memory template's {id} carries NO complete callback (resources.ts
  // registers `list: undefined` and no complete map) — docs/concepts/mcp-surface
  // .mdx rules this out deliberately (enumerating {id} is a cross-tenant
  // existence oracle by a different door), so this must stay false.
  assert.deepEqual(completions.resources, [
    { name: 'memory', variables: [{ name: 'id', completable: false }] },
  ])
})

test('the search surface is the WIDER searchQuerySchema on BOTH transports', () => {
  // Regression guard (Codex P2, gen-transport-surfaces.mjs:134): the REST search
  // route .parse()s searchQuerySchema (query + limit + type/scope/project/status
  // filters + asOf). The committed REST surface must reflect what the route
  // actually parses, so the filter fields MUST be present — otherwise the REST
  // contract undercounts and misdocuments the real wider surface. Since the MCP
  // search tool ALSO registers searchQuerySchema now (the historical narrow
  // query+limit tool schema is gone — ONE validation boundary, hard rule 2),
  // both transports must carry the same wider field set.
  const surfaces = JSON.parse(
    readFileSync(join(here, '../fixtures/transport-surfaces.json'), 'utf8'),
  )
  const widerFields = ['asOf', 'limit', 'memoryType', 'project', 'query', 'scope', 'status']
  const searchRoute = surfaces.rest.routes.find((r) => r.path === '/api/v1/search')
  assert.ok(searchRoute, 'REST surface must expose the /api/v1/search route')
  const props = searchRoute.requestSchema.properties
  for (const field of widerFields) {
    assert.ok(field in props, `REST search request schema must carry the ${field} field`)
  }
  // The MCP search tool registers searchQueryV4Schema — a strict SUPERSET
  // composition over the same wider searchQuerySchema (V2 added memoryTypes[]
  // and the recordedAfter/recordedBefore range; V3 added the continuation
  // pair cursor + projection, issue #49; V4 adds `order`, issue #134). REST
  // stays on searchQuerySchema until its own stacked slices land, so MCP must
  // carry every wider field plus exactly the V2 axes + the V3 pair + order.
  const v4Fields = [
    ...widerFields,
    'memoryTypes',
    'recordedAfter',
    'recordedBefore',
    'cursor',
    'projection',
    'order',
  ].sort()
  const searchTool = surfaces.mcp.tools.find((t) => t.name === 'search')
  // V4 composes as a UNION (relevance | chronological — ADR-0011 "unions grow
  // by variant"; `query`'s conditional optionality can't be expressed as a
  // single-object override under Zod 4's safeExtend assignability guard, see
  // packages/schema/src/search-list.ts), so inputSchema serializes as
  // {anyOf: [...]} rather than a flat {properties: ...}. Both branches carry
  // the IDENTICAL property set (only query's requiredness and order's literal
  // value differ between them, never the key set) — assert both to prove that
  // invariant, not just pick one.
  assert.ok(
    Array.isArray(searchTool.inputSchema.anyOf),
    'V4 input is a union of two order variants',
  )
  assert.equal(searchTool.inputSchema.anyOf.length, 2)
  for (const variant of searchTool.inputSchema.anyOf) {
    assert.deepEqual(
      Object.keys(variant.properties).sort(),
      v4Fields,
      'each order variant of the MCP search tool surface carries the wider set + V2 axes + cursor/projection + order',
    )
  }
})

test('generated MCP and REST contracts advertise the recorded-bound precision limit', () => {
  const precision = /at most 3 fractional-second digits/i
  const surfaces = JSON.parse(
    readFileSync(join(here, '../fixtures/transport-surfaces.json'), 'utf8'),
  )
  const searchTool = surfaces.mcp.tools.find((tool) => tool.name === 'search')
  // V4's inputSchema is a union (anyOf) of the relevance/chronological order
  // variants (see the previous test) — assert BOTH branches, not just one,
  // so a future edit that only updates one variant's description is caught.
  for (const variant of searchTool.inputSchema.anyOf) {
    for (const field of ['recordedAfter', 'recordedBefore']) {
      assert.match(
        variant.properties[field].description,
        precision,
        `MCP tools/list must advertise ${field} precision on every order variant`,
      )
    }
  }

  const openapi = JSON.parse(
    readFileSync(join(here, '../../docs/api-reference/openapi.json'), 'utf8'),
  )
  const listParams = openapi.paths['/api/v1/memories'].get.parameters
  for (const field of ['recordedAfter', 'recordedBefore']) {
    const parameter = listParams.find((item) => item.name === field)
    assert.match(
      parameter.schema.description,
      precision,
      `REST OpenAPI must advertise ${field} precision`,
    )
  }
})
