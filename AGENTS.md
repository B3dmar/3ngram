# AGENTS.md — instructions for AI coding agents

Canonical contributor + AI-assistant guide for this repo (Claude Code reads it via `CLAUDE.md`; Codex reads it natively). Keep it current — it is the contract for how code is written here.

## What this repo is

3ngram: persistent, typed memory for AI agents — an open-source memory engine,
MCP server, REST API, SDK, CLI, worker, and self-host backend. The managed
dashboard and cloud operations are proprietary and live in `3ngram-platform`.

**Where the design lives:**

- `docs/concepts/` — **shipped** system design (architecture, data model, MCP, memory model, scopes, testing). An unbuilt design must open with `Status: design, not built.` A mixed page (shipped contract + open proposals) must say so on the status line — see `docs/concepts/mcp-surface.mdx`.
- `docs/reference/` — generated MCP/CLI/SDK/OpenAPI (`pnpm run docs:generate`; CI diffs it).
- GitHub issues/PRs — live work and all planning. An epic, feature or spike is an issue of type `Epic`, `Feature` or `Spike` (features and spikes as sub-issues of their epic); a spike posts its written result on its issue. Repo docs hold documentation and the design decisions a page records, never planning documents (a `Status: design, not built.` concept page is a design record; its scope, sequencing and acceptance belong in the issue). The same rule applies in `3ngram-platform`. Do not add a third backlog.
- 3ngram (`work` / `3ngram`) — the durable record of why and when a decision was made.

## Layout

pnpm + Turborepo monorepo (`pnpm-workspace.yaml`).

- `apps/` — `server` (MCP + REST), `worker` (BullMQ jobs), `cli`.
- `packages/` — `schema` (Zod — the single validation boundary), `db` (Drizzle + tenant access), `core` (business logic), `llm`, `config`, `sdk`.
- `eval/` — golden-set evaluation harness.

## Commands

```bash
pnpm install --frozen-lockfile   # never plain install in CI
pnpm build                       # turbo run build
pnpm lint                        # Biome only (biome ci .) — format + no-raw-db rule
pnpm check                       # lint + typecheck (Biome + tsc)
pnpm test                        # unit tests
pnpm test:integration            # integration suites (require an ephemeral DB — see below)
pnpm db:migrate                  # apply Drizzle migrations
```

## Hard rules (lint-enforced where possible, review-enforced otherwise)

Each rule names its enforcement. Where that is **review**, there is no check to hide
behind — say so in the PR description.

1. **Never merge/delete memory data on a write path.** Append-and-supersede only (docs/concepts/memory-model.mdx). Any code that destroys memory rows is a bug by definition. Two carve-outs, each audited by a memory event. First, decided with issue #233: filing metadata (`scope`, `project`, `tags`) may change in place through the `revise` tool's move disposition, audited by a `revise` memory event that records the filing before and after, and an `asOf` read therefore reports a moved memory under its current filing. Second, decided with issue #217: the status transition `active → archived` — blocker `resolve`, the `revise` archive disposition and the REST archive route — each recorded by an `archive` memory event; it licenses that one transition, never an in-place content or history edit. Content and topic never change in place, and a validity window only ever closes (`valid_to` set by supersession or blocker resolve), never rewritten. `last_reviewed_at` is review metadata, not memory data: the `revise` reaffirm disposition (issue #218) stamps it, audited by a `reaffirm` memory event, and touches nothing else. — *Enforcement: **review**, plus the supersession suites in `packages/db` and the eval's `supersession_correct` floor.*
2. **One validation boundary**: enums/constraints live in `packages/schema` (Zod). No re-validation in services; DB CHECKs are generated. — *Enforcement: **review**.*
3. **All DB access through `withTenant()`** (`packages/db`). Raw pool access is banned. Every user-owned table — including relation tables — carries `user_id`; cross-tenant FKs are composite `(user_id, …)`. — *Enforcement: `no-raw-db.grit` (Biome plugin) + `scripts/check-db-access.sh` (path-scoped: no pool/drizzle handle or Postgres driver import outside `packages/db`).*
4. **No `it.skip`/`todo` on main. No flake retries.** A failing test gets fixed or deleted-with-issue (`docs/concepts/testing.mdx`). — *Enforcement: `scripts/check-no-skip.sh` (also catches `.only` and chained modifiers); `scripts/check-db-shards.sh` catches an integration test that no shard runs.*
5. **Layering**: `apps/*` → `packages/core` → `packages/db`. Transports (REST routes, MCP tools) contain zero business logic. 50-line functions, 500-line files. — *Enforcement: **review** (the size limits are targets, not lint rules).*
6. **No memory content in logs/traces/metrics** — IDs, types, lengths, hashes only. — *Enforcement: **review**.*
7. **Supply chain**: `strictDepBuilds` is on and `ignoreScripts` is banned (it would swallow the tripwire); GitHub Actions pinned by full SHA; lockfile frozen. — *Enforcement: `scripts/check-no-lifecycle-scripts.sh`, `scripts/check-action-pins.sh`, `scripts/check-workflow-safety.sh`, `scripts/check-dependency-licenses.mjs`, `scripts/check-override-freshness.mjs` (advisory overrides must still reach the graph), and `--frozen-lockfile` in CI.*
8. **The MCP surface earns its size by evidence, not by a count.** Adding or changing a tool requires: a JTBD no existing tool covers (`docs/concepts/mcp-design.mdx`); a regenerated surface snapshot committed with the change (`pnpm run docs:generate`, plus `eval/fixtures/transport-surfaces.json` and the tool-selection embeddings when a description moves); and its scenarios in `eval/fixtures/tool-selection.json` — exactly 5 agent utterances per registered tool, pinned by a unit test, so a new tool without them fails before the gate even scores. There is no numeric ceiling — `MAX_TOOLS`/`MAX_PROMPTS` were removed once the property they proxied for could be measured, and a twelfth tool is not blocked, only a twelfth tool that reads like an existing one. — *Enforcement: the `eval-gate` required check (floors on `selection_accuracy_at_1`/`selection_margin`, ceiling on `max_description_overlap`); the `docs-reference` byte-for-byte diff for the regenerated snapshot; and `check` — the `quality (unit)` lane's `pnpm test` — for the per-tool scenario count (`eval/test/tool-selection.test.mjs`). The JTBD itself is **review**.*

## Database / env safety

Integration tests run destructive cleanup (`resetDomainTables()` TRUNCATEs domain tables CASCADE). Because of that, a repo-root `.env` pointing a plain `DATABASE_URL` at production can let test setup truncate live data. Rules:

- **Repo-root `.env` must never carry a plain `DATABASE_URL` pointing at production.** For a local reference to prod, use `PROD_DATABASE_URL` (never consumed by tests or the runtime client).
- **Integration tests require a provably ephemeral DB.** Provably ephemeral = a `postgres://` or `postgresql://` URL with a host on the loopback allowlist (`localhost`, `127.0.0.1`, `::1`) and no query parameters (node-postgres lets `?host=` replace the host) OR `I_AM_AN_EPHEMERAL_DB=1` is set explicitly. A managed-provider suffix (e.g. `.neon.tech`) is NOT proof of ephemerality — prod is itself a pooled host on the same provider. The guard (`packages/db/test/integration/ephemeral-guard.ts`) checks BOTH `DATABASE_URL` and `DATABASE_URL_UNPOOLED` and aborts loudly before any truncate.
- **Never add a `process.env.DATABASE_URL ||`/`??` fallback in test or setup code** — it routes truncates around the host check. Require the env and fail closed; `scripts/check-db-access.sh` lints for this.

## Workflow

- Branches: `feat/*|fix/*|chore/*` → PR to `staging` → PR `staging` → `main`. Both protected (PR-only, merge commits). PRs < 200 lines where feasible; stack bigger work.
- Closing keywords (`Closes #N`) fire only on a merge into `main`, so one in a PR to `staging` closes nothing. After opening a `staging` → `main` promotion, run `scripts/promotion-closes.sh --apply <promotion-pr>`: for each open issue in this repository that a carried PR's body names with a closing keyword (outside comments and code) and the promotion body does not close yet, it appends a `Closes #N` line. Run it without `--apply` to only print the lines.
- A PR touching `apps/*` or `packages/*` needs a changeset (publishable libs need release notes too). Docs/test-only: empty changeset. Renovate PRs on `renovate/automerge/*` heads (devDependency patch/minor, GitHub Actions digest pins) are exempt; any other Renovate PR, including Docker base-image digests, needs a human-added changeset before merge.
- Conventional commits: `<type>(<scope>): <subject>`, imperative, ≤ 50 chars.
- **Reviewer-bot comments.** Before a PR merges, every reviewer-bot comment (Codex, CodeQL, any review bot) has a reply: fixed (name the commit), deferred to a linked issue, or declined with evidence. Do not chase a zero-comment run: fix a bounded set of correctness findings (P1s, a write, data shown outside its account or selection, a violated release requirement) and file the rest as follow-up issues. Once that set is closed, a new bot comment reopens the merge gate only when it demonstrates a material regression or a violated release requirement; any other still gets its reply (deferred or declined) before the merge. The bots review every push, so list what is unanswered after the last push: `scripts/pr-bot-status.sh <pr>...` (one GraphQL call over the PRs' inline review threads and Codex's review summary; a reply or a resolved thread answers one; exit 1 while any is open or Codex has not completed a review of the head commit).
- A PR that regresses the blocking golden-set eval does not merge — do not "fix" the eval to pass it.
- Every source file carries an SPDX header (`LICENSING.md`).
- Concept docs describe shipped behavior. Changing a tool, table count, or enforcement claim means updating the matching `docs/concepts/` sentence in the same PR (`scripts/check-docs-truth.sh`).
