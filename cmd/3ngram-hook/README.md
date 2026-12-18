# 3ngram-hook

Static, zero-dependency Go binary that integrates Claude Code and Codex with the 3ngram
REST API (`/api/v1`). It replaces forked bash hook scripts — fetching a session
briefing and surfacing relevant memories before file edits — all fire-and-forget
so a hook never blocks your workflow.

The one exception is opt-in, off by default and deprecated: the
[Stop debrief nudge](#stop-nudge-default-off) continues a turn when the server
says the session is worth debriefing. It runs only with
`THREENGRAM_STOP_NUDGE=1`; everything else, including the rest of the Stop hook,
stays fire-and-forget.

Built for the 3ngram backend:
the briefing reads the single `GET /api/v1/briefing` orientation endpoint and the
precheck surfaces memories via `POST /api/v1/search`. The binary is a read-side
context feed plus session BOOKKEEPING (`agent_sessions` open / heartbeat /
triage / close — no memory rows, ever); high-value write capture (LLM-summarized
decisions/commitments) is handled by the `/debrief` skill, not a mechanical hook.
The nudge does not change that: it asks the *model* to call `remember` /
`resolve`, and writes nothing itself.

## Subcommands

| Command | Hook Event | Description |
|---------|-----------|-------------|
| `3ngram-hook briefing` | SessionStart | Fetch `GET /api/v1/briefing?mode=full`, render + locally truncate the markdown briefing, open/refresh the session row, and inject the `sessionRunId` |
| `3ngram-hook stop` | Stop | Refresh the session lease (`POST /api/v1/agent-sessions/heartbeat`). With `THREENGRAM_STOP_NUDGE=1` it additionally runs the [debrief nudge](#stop-nudge-default-off); without it, never blocks, never prints, always exits 0 |
| `3ngram-hook heartbeat` | Stop | **Alias for `stop`** — identical behavior. Kept so existing registrations keep working; the nudge is gated by the flag, not by the subcommand name. **Register one or the other, never both** (see below) |
| `3ngram-hook close` | SessionEnd | Stamp `closed_at` by natural key (`POST /api/v1/agent-sessions/close`). One POST with a 1 s timeout, fire-and-forget |
| `3ngram-hook precheck` | PreToolUse | Surface related memories before Write/Edit/apply_patch (`POST /api/v1/search`) |
| `3ngram-hook sync [--push\|--pull\|--both]` | (none) | **Deferred** — a no-op (prints "not yet supported" and exits 0); the sync routes do not exist yet. SessionEnd now runs `close` instead |
| `3ngram-hook verify` | (manual) | Print resolved API base + key status, probe `GET /api/v1/briefing` |
| `3ngram-hook version` | (manual) | Print the binary version (also `--version`) |
| `3ngram-hook capabilities` | (plugin) | Print what this build supports, one token per line (`via-plugin`, the commitments contract) |
| `3ngram-hook commitments list [--scope S] [--include-unscoped] [--github] [--cwd DIR]` | (plugin) | **Not a hook.** Read-only data path of the Claude Code commitment panel ([#255](https://github.com/B3dmar/3ngram/issues/255)). Prints one JSON envelope; see [Commitments read path](#commitments-read-path) |
| `3ngram-hook commitments show <memoryId> [--expect-fingerprint F] [--scope S] [--include-unscoped] [--github] [--cwd DIR]` | (plugin) | **Not a hook.** One commitment for the panel's detail view: the stored memory, its redacted history and related evidence |
| `3ngram-hook commitments context [--scope S] [--include-unscoped] [--cwd DIR]` | (plugin) | **Not a hook.** Same envelope context as `list` (backend host, credential fingerprint, selector) with **no network call** |
| `3ngram-hook commitments check` | SessionStart (started after the briefing) and on demand | **Not a hook.** The local evidence check ([#662](https://github.com/B3dmar/3ngram/issues/662)): stages a resolution proposal for each commitment whose `doneWhen` is done. The one commitments operation that writes; see [Evidence check](#evidence-check) |

Every subcommand accepts `--agent <name>` — the harness half of the session
natural key `(agent, session_id)`. Claude Code is detected from its own
environment; name the harness explicitly anywhere else (see
[Session lifecycle](#session-lifecycle)).

## Commitments read path

`3ngram-hook commitments` is called by the Claude Code commitment panel, not by a hook event. It prints exactly one JSON envelope (`"contract": "3ngram-hook.commitments.v1"`) and exits `0` on success (partial results included), `1` on a problem decided locally without a request (`usage`, `no_key`, `invalid_selector`, `context_changed`) and `2` on anything decided at or on the way to the backend (including `outside_selector`, which needs the first read). Golden envelopes live in [`testdata/commitments/`](testdata/commitments/).

- **Read-only by construction.** Every request goes through `apiGet`, which can only send `GET`, to `/api/v1/me`, `/api/v1/briefing`, `/api/v1/memories/:id`, `/api/v1/memories/:id/history` and `/api/v1/proposals`. A parse-level allowlist in `readapi_test.go` holds every data-path file (`commitments*.go`, `readapi*.go`) to it: no reference to the write-capable `apiRequest`, no `http` convenience call or default client, no `os` member beyond reading the environment and working directory, no `ioutil`, `exec` only in `commitments_github.go` and only as `exec.CommandContext(ctx, "gh", "api", "--method", "GET", path)`, and requests only as exactly `http.MethodGet`. A memory id is put into a path only as one escaped segment, and the dot segments `.` and `..` are refused; what an id may look like stays `packages/schema`'s to decide. Redirects are never followed, so the key cannot be replayed to another host.
- **Selector.** The project comes from the same git-remote rule as `briefing`. Without `--scope` the read is `kind=project`. With `--scope` it is `scope_project`, strict unless `--include-unscoped` is given; `--include-unscoped` without `--scope` is rejected before any request. A briefing echo wider than the request fails the read with `selector_mismatch`.
- **Unscoped rows are verified, never inferred.** With `--include-unscoped`, a row the strict read also returned is `project`. Any other row is read back through `GET /api/v1/memories/:id` (at most 25, 4 at a time) and labelled `unscoped` only when its stored project is null in the requested scope; a row that moved, was superseded, archived or deleted is dropped and counted as `changedDuringRead`, and a row that could not be read is `unknown`. The strict read runs only after the widened one has answered, so a row it returns describes the filing at or after the widened read, and its own echo is checked too: if it answered under a wider selector, its rows are verified like the others.
- **One deadline, one credential.** The 9 s deadline starts before anything that can block, the `git` call that derives the project included, and every request of the operation shares it; SIGTERM or SIGINT cancels it. Work the deadline cut is reported under `partial`, never silently dropped. The API base and key are resolved once per operation, so a key file rotated mid-operation cannot make two reads of one envelope authenticate as different accounts. A 200 briefing that omits either commitment section, or its count or items, fails as `bad_response` rather than reading as an empty list.
- **Context fingerprint.** Every envelope, errors included, carries `context.fingerprint`, a hash of the API base, a hash of the key and the requested selector. `commitments context` computes it without a request, so the panel can check whether rows it holds still belong to the current context after a read failed without an envelope.
- **`show` decides membership first.** It reads `GET /api/v1/memories/:id` and checks it against the selector exactly as the briefing filter does; a commitment outside it answers `outside_selector` with no topic or content, and no history or evidence request follows. `--expect-fingerprint` is compared before any request, so a detail asked for under a context that has since changed answers `context_changed` without reading anything. The detail's `doneWhen` is the commitment's explicit done-condition as the server stores it, or `null` when none was set. A server that does not send the field (older than issue #662) leaves it unknown: `doneWhen` is then `null` and is also listed under `missing`.
- **The whole detail response is redacted.** History (`GET /api/v1/memories/:id/history`) describes other memories too. A lineage node or relationship partner is kept only when that memory is inside the selector, an edge only when both its ends are, and everything else is reduced to `hiddenOutsideSelector` counts with no id, topic, project or scope.
- **Evidence is for review, not proof.** A newer memory that updates, extends or supersedes the commitment (a `derives` edge is not evidence), and a pending `updates`/`extends`/`supersedes` consolidation proposal touching it (`GET /api/v1/proposals?status=proposed`, newest 100, tenant-wide), are listed as related evidence. A proposal's partner topic and rationale are shown only when both of its ends are inside the selector; partners are read back at most 3 per detail; a proposal whose partner was verified outside the selector counts under `hiddenOutsideSelector`, one whose partner could not be verified under `unverifiedPartners`. Each evidence item's `relation` is the other memory's place relative to the commitment: `successor` (newer, updates or supersedes it) or `predecessor`. With nothing found the verdict is `none_found`, and `evidence.inspected` says exactly which window was searched, because a bounded window cannot prove no evidence exists. When neither the history nor the proposals could be read, and no GitHub reference was checked, the verdict is `not_inspected`: nothing was searched. A history or proposals answer missing a field the evidence reads (a group, an edge's endpoints, a proposal's ids) is rejected as `bad_response`, never read as empty.
- **GitHub references (`--github`) are related evidence, never proof.** Each reference a commitment names (its topic for `list`, topic and content for `show`) is read with exactly one command, `gh api --method GET repos/{owner}/{repo}/issues/{number}`, which answers for issues and pull requests alike, so a reference's type is never guessed. `gh` is pinned to github.com (`GH_HOST=github.com`, any `GH_REPO` dropped), runs with prompts, pager and update checks off, in its own process group that is killed when the operation ends. URLs and `owner/repo#N` name their repository and are resolved for any row. A bare `#N` resolves only against a github.com `origin` remote, only for a row whose filing is verified `project` with that project equal to the remote's repository name, and never right after a word with a separator inside it (`3ngram-platform #718`, but also `follow-up #12`): those are skipped and counted under `ambiguousSkipped`, because resolving one against the wrong repository would be worse than not resolving it. Write `owner/repo#N` to be unambiguous. At most 10 references are looked up per operation, 4 at a time, under the shared deadline. A merged pull request or closed issue makes the detail verdict `review`; an open reference, or a pull request closed without being merged, is listed as context and changes nothing; references keep the order the text names them in, so the cap keeps the first ones; github.com remotes are parsed structurally (scheme, user, port and host case), not by fixed prefixes; `not_found` means not found or not visible to the signed-in `gh` user. Titles are third-party text, cut to 200 characters. A missing or signed-out `gh`, a rate limit or the deadline stops the batch (`gh_missing`, `gh_unauthenticated`, `rate_limited`, `timeout`); a reference GitHub refuses on its own (`forbidden`, `unavailable`) leaves the rest of the batch running; either way `partial` says how many of the references found were checked.
- **Ownership and source.** The hook does not yet read `commitments.owner` or a memory's source session (the history read exposes the creating run as `createdBySessionRunId` since #262), so every row reports ownership `unclear` (`owner_not_exposed`) and the envelope lists both under `missing`.

## Evidence check

`3ngram-hook commitments check` looks at the commitments that declare a `doneWhen` and proposes resolving the ones whose evidence says done. It never resolves anything: each proposal waits in `review_proposals` for you to accept or reject.

- **One read.** `GET /api/v1/commitments/done-when` lists your open and waiting commitments that have a `doneWhen`, oldest `updatedAt` first, at most 25. The rest wait for the next run: the read's `nextCursor` is kept and passed on the next run, and after the last page the walk starts again from the oldest.
- **GitHub references** are read exactly as `--github` reads them: one `gh api --method GET repos/{owner}/{repo}/issues/{number}`, pinned to github.com, with your own `gh` sign-in. A pull request is done when it is merged. An issue is done when it is closed as `completed`. A pull request closed unmerged, an issue closed as `not_planned` or `duplicate` or with no reason, an open one, one GitHub does not have, and a URL whose kind (`issues` or `pull`) disagrees with what GitHub says it is are not done. This is stricter than `--github`, which shows any closed issue for review.
- **Memory references** are read with one `GET /api/v1/memories/:id` each. A commitment is done when it is resolved, and a blocker when `resolve` archived it. A memory that was revised is superseded: not done, and reported so you can point `doneWhen` at its successor. An archived blocker that was then revised looks like a resolved one, so for a blocker the check also reads `GET /api/v1/memories/:id/history`: a `supersedes` or `updates` successor means revised, and the blocker counts as done only when that history is whole (its lineage section loaded and its successor list not truncated; otherwise the check reports `history_unavailable`, retried with its page, or `history_truncated`). The server reads the memory again before it stages anything.
- **Staging.** Each commitment whose reference is done is sent to `POST /api/v1/resolution-proposals/evidence` with the state observed and the time the reference was read. The answer is `staged`, `pending` (a proposal is already waiting) or `decided` (this observation was proposed before and decided; it is never staged again), or a refusal (the commitment is no longer open, or its `doneWhen` changed). That POST lives in `evidence_stage.go`, outside the read-only globs above, and `TestEvidenceStageIsTheOnlyWrite` pins it to that one route.
- **At most once a day per reference.** What each reference said is remembered for 24 hours in `$XDG_CACHE_HOME/3ngram/commitment-checks.json` (default `~/.cache/3ngram/commitment-checks.json`, mode 0600), with the cursor, per backend and API key. Two commitments naming the same reference share that one read, and each is staged once a day. The file stores hashes, never a reference. A lock file beside it lets one run at a time check: a run that finds it held for 2 s checks nothing, since the other run is doing the work.
- **Failures cost nothing.** Every call has a timeout (15 s each, 2 min in all). A missing `gh`, a signed-out `gh`, a rate limit or a network failure is reported on stderr, stages nothing for what it stopped, is not remembered, and the command still exits `0`. After a rate limit, a timeout or an unavailable server, the next run reads the same page again. A missing or signed-out `gh` needs you, so the walk goes on and comes back to those references; it stops only the GitHub lookups, and memory references are still checked.
- **When it runs.** After every SessionStart briefing, `3ngram-hook briefing` starts the check in its own process group, with stdin, stdout and stderr on the null device, and does not wait for it: the process-group kill that ends the briefing does not stop it, the harness never waits for it, and its failure never changes the briefing's output or exit code. `THREENGRAM_COMMITMENT_CHECK_DISABLE=1` turns that off; the command still runs on demand.
- **Output.** stdout is one JSON line of counts (`read`, `cached`, `notDone`, `staged`, `pending`, `decided`, `refused`, `deferred`, `failed`, `hasMore`). stderr names commitments by memory id with a fixed word, never a reference, a title or content.

## Session lifecycle

`briefing`, `stop` and `close` drive the `agent_sessions` bookkeeping row
described in [`docs/concepts/session-continuity.mdx`](../../docs/concepts/session-continuity.mdx).
Nothing here writes a memory.

- **SessionStart** (`briefing`) resolves the hook's `source`: `startup` opens the
  row and stamps the `{id, topic, status}` commitments that survived the local
  `BRIEFING_MAX_TOKENS` truncation; `resume` reuses the row and never restamps;
  `compact` is neither an open nor a restamp — it heartbeats the row to recover
  the `sessionRunId` that compaction discarded with the context; `clear` asks the
  server which of the two it is — a `404` means the harness minted a new
  conversation id, so it opens as `startup`, while a `200` is already the answer
  (the probe returned the run id and refreshed the lease, so no second call is
  made). Any other probe result is not an existence answer: the briefing is still
  delivered, the lifecycle is skipped, and one line goes to stderr.
- A failed or unparseable briefing does **not** skip the open. The read and the
  bookkeeping write are independent calls, and Stop never creates a missing row —
  so the session would otherwise run unattributed because one read went wrong.
  `briefedMemories` is omitted in that case, since no briefing was delivered.
- The `sessionRunId` and authenticated account ID are appended to the injected
  briefing. The account comes from `GET /api/v1/me`, read alongside the briefing
  with a 1 s deadline and the same captured credential as the lifecycle call.
  The instruction permits `remember` / `revise` / `resolve` attribution only
  when the intended connector's `describe_environment.account.id` matches.
  If identity or the credential is unavailable, no run ID is exposed. A session
  event with no credential emits the same optional-attribution instruction without a
  network call; manual calls without a session ID and suppressed hooks stay
  silent. Agents verify the intended account through `describe_environment`.
  An unverified target defers the write; a verified account without a matching
  run ID may receive writes with `sessionRunId: null` only when the target
  tool's input schema accepts null. This explicitly skips attribution and all
  session lifecycle changes. Older servers, or unknown support, defer the write.
  Omission is not a fallback here: it may attach to another conversation's sole
  open session. The instruction never tells the agent to switch accounts to fit
  the ID. Propagation remains
  **model-mediated and best-effort**; the server still rejects foreign run IDs.
- **Stop** (`stop`) keeps the lease live across completed turns. That half is
  unconditional and always silent. The [debrief nudge](#stop-nudge-default-off)
  is additive and **off unless `THREENGRAM_STOP_NUDGE=1`**.
- **SessionEnd** (`close`) is best-effort by construction: a killed terminal or a
  failed POST just leaves the row for the lease-expiry sweep.

Sub-agents (`THREENGRAM_HOOK_ROLE=subagent`) and secondary git worktrees are
skipped by all three, exactly as the briefing auto-pull already was. Register
main-agent `Stop` only — never `SubagentStop`.

Account selection belongs to the launch environment: use the same API key for
SessionStart, Stop and SessionEnd. Scope and project only filter that account;
they do not select it. This account check does not route desktop or CLI sessions
to another account. Keep existing sessions on their original credential.

## Stop nudge (default-off)

**Deprecated.** The nudge did not meet its validation bar and will be removed
with the session closer; leave `THREENGRAM_STOP_NUDGE` unset. See
[Deprecation](../../docs/concepts/session-continuity.mdx#deprecation).

`3ngram-hook stop` can also ask the server whether this turn is worth a debrief,
and — only if the server says yes — continue the turn with the debrief prompt.
It implements layer 4 of
[`session-continuity.mdx`](../../docs/concepts/session-continuity.mdx) and is
**off unless you set `THREENGRAM_STOP_NUDGE=1`**. With the flag unset the Stop
hook is only the lease heartbeat (the natural key, no message content) and never
calls a triage route at all.

**3ngram owns the words, the hook owns the trigger.** Each Stop:

1. `POST /api/v1/agent-sessions/triage/begin` with the natural key. The **server**
   evaluates the entry rule and the debounce and answers `armed` — so the rule is
   identical on every harness. Most Stops decline, and a decline is silent.
2. If armed, `GET /api/v1/prompts/debrief` renders the prompt for this run, with
   the run's briefed commitments inlined as an id → topic/status mapping.
3. The prompt is emitted **verbatim** as a blocking Stop envelope
   (`{"decision":"block","reason":…}`). The hook never edits the text.
4. On the next Stop, `begin` reports the attempt is still `pending` and hands
   back its id, and the hook calls `POST …/triage/complete` to absorb whatever
   the continuation wrote. No local state file is involved — the attempt id
   round-trips through the server, because Stop is a fresh process every time.

An attempt the hook armed but showed no debrief for — a finalize-only Stop whose
`begin` armed, or a failed prompt fetch — is released with `defensive: true`, so
it lands `expired` and nothing written meanwhile counts as covered (issue #189).
A server older than that field rejects it with a 400, and the hook then sends the
plain complete.

No turn-count hint is sent: neither harness puts a turn count in the Stop
payload, and the transcript is not a stable interface. The server's elapsed-time
and untriaged-event disjuncts cover the debounce without it.

**The cap.** Injection is capped at **one per attempt**, and the count lives in
the server's `pending` state rather than in a counter the hook cannot keep. That
matters because the loop guard cannot be trusted: Codex has no continuation cap
at all, Claude's eight-block override is configurable
(`CLAUDE_CODE_STOP_HOOK_BLOCK_CAP`) and can fail to propagate
(anthropics/claude-code#54360), and Gemini CLI 0.30.0 hardcodes it false
(gemini-cli#20426). Because `begin` arms exactly once per attempt and re-arming
requires a provenance event outside the stamped watermark, an ungated loop is
not possible: a continuation that writes nothing cannot re-arm (nothing new
exists) and one that writes something cannot re-arm on its own writes
(`complete` absorbed them). The honest residual bound is **one nudge per turn
that produced new provenance**, not "never twice in a session". Full analysis in
the `maxInjectionsPerAttempt` comment in `nudge.go`.

**Failure is always silent.** A dead server, a 404, a rejected facet or an empty
prompt all exit 0 with nothing on stdout. A blank `reason` is a hook *failure* on
Codex, so the hook declines to inject rather than emit one — and hands the armed
attempt back so the closer still picks the session up.

<!-- markdownlint-disable-next-line -->
> **Register `stop` OR `heartbeat` — never both.** They are the same command,
> and a harness runs every matching hook for an event **concurrently**. Two
> processes for one Stop means one of them can arm an attempt while the other
> sees it as `pending` and finalizes it before the first has emitted its
> envelope; that continuation's writes then land outside the stamped watermark
> and a later Stop can nudge a second time for the same work. One registration
> makes this unreachable — and since
> [issue #188](https://github.com/B3dmar/3ngram/issues/188) the server also
> guards it: `begin` withholds the `attemptId` on a `pending` attempt younger
> than `SESSION_TRIAGE_MIN_ATTEMPT_AGE_SECONDS` (default 30) and answers
> `pending-fresh`, so a sibling process has nothing to finalize. That makes the
> duplicate registration survivable, not correct: it still doubles every hook
> call this Stop makes.
>
> The hook's own finalize Stop is exempt — it sends `stopHookActive:true` on
> `triage/begin`, which is how the server tells the continuation of an attempt
> from a sibling racing the delivery that armed it. On a harness that never sets
> `stop_hook_active`, a continuation shorter than the floor has its finalize
> deferred to the next Stop instead.

**Facets come from the session row, not from this process.** The hook sends only
the natural key to `GET /api/v1/prompts/debrief`; the server fills `scope` and
`project` from `agent_sessions`. That matters when a tenant retrieval policy
narrows a `kind=all` briefing to a default scope — the row records the scope the
agent was actually briefed under, and `THREENGRAM_SCOPE` may not even be set.

### Validation checkpoint — do this before relying on it

Claude Code's own hooks reference and Anthropic's shipped `ralph-wiggum` Stop
plugin currently document **different** blocking shapes (the plugin uses
top-level `decision`/`reason`, which is what this hook emits; the reference now
documents `hookSpecificOutput.continueConversation`). We follow the working
artifact, but that is an empirical bet on your installed build:

> **Enable the flag once and verify a Stop actually continues the turn on your
> Claude Code version.** If the turn stops instead, the envelope needs the
> `continueConversation` form — a two-line change in `continuationEnvelope`
> (`nudge.go`), which documents both shapes and the swap.

Beyond that, this is the "one project, one harness, default-off" rollout the
concept page requires: turn it on for **one** project first and measure the
extra-turn cost and ignore-rate before widening. The go/no-go bar is the
validation bar on that page, and it has not been measured yet.

## Build (from source)

```bash
cd cmd/3ngram-hook
CGO_ENABLED=0 go build -trimpath \
  -ldflags="-s -w -X main.version=$(git describe --tags --match '3ngram-hook-v*' --always --dirty 2>/dev/null || echo dev)" \
  -o 3ngram-hook .
```

A plain `go build` leaves `main.version` at its `"dev"` default, so
`3ngram-hook version` prints `3ngram-hook dev` and nothing records which commit
the binary came from. The `-X main.version=` stamp above fixes that, and
`-trimpath` matches what the release workflow does. On a branch that carries a
`3ngram-hook-v*` tag, `git describe` reports the nearest tag plus the distance
to it, so a source build reports something like
`3ngram-hook 3ngram-hook-v1.0.0-12-ga1b2c3d` — `-dirty` appended when the
worktree has uncommitted changes. Where no such tag is reachable (a shallow
clone, or a branch the tag has not been merged into) `--always` falls back to
the bare sha. In a tarball with no `.git`, `git describe` fails and the
`|| echo dev` fallback keeps the version at `dev`; without it the stamp would be
empty and `3ngram-hook version` would print no version at all.

`contract_gen.go` is generated and committed, so a source build needs no Node
toolchain. It carries the bounds the hook must honour before it builds a
request body (`MAX_BRIEFED_MEMORIES`, and `MAX_SESSION_EXCERPT_LENGTH`, unused
since the Stop hook stopped sending the message), mirrored
from `packages/schema` by `scripts/gen-hook-contract.mjs`. Regenerate with
`pnpm run docs:generate` from the repo root; CI's `docs-reference` lane diffs it
byte for byte, so a schema change that is not regenerated goes red. Nothing else
from the Zod boundary is mirrored — the server's parse is the single validator
for shapes.

Cross-compile:

```bash
GOOS=darwin GOARCH=arm64 CGO_ENABLED=0 go build -trimpath \
  -ldflags="-s -w -X main.version=$(git describe --tags --match '3ngram-hook-v*' --always --dirty 2>/dev/null || echo dev)" \
  -o 3ngram-hook-darwin-arm64 .
```

## Install (released binaries)

The first release is
[`3ngram-hook-v1.0.0`](https://github.com/B3dmar/3ngram/releases/tag/3ngram-hook-v1.0.0)
(2026-10-29), published by
[`release-3ngram-hook.yml`](../../.github/workflows/release-3ngram-hook.yml).

Two things that mislead here:

- The repo's `v*` tags (`v1.6.3`, …) release the **npm packages**, not the hook.
  `cmd/` is not a pnpm workspace member, so changesets can never emit a
  `3ngram-hook-v*` tag — the hook's version series is independent and advances
  only when someone pushes such a tag deliberately (see [Releasing](#releasing)).
- `npm i -g 3ngram` installs the CLI from `apps/cli`. It does not provide
  `3ngram-hook`, which is Go-only and ships no npm package.

Each release carries per-target `.tar.gz` archives for Linux and macOS
(`amd64` + `arm64`) plus a `checksums.txt` (sha256) on
[GitHub Releases](https://github.com/B3dmar/3ngram/releases). Verify the
`sha256` checksum, unpack onto your `PATH`, then continue with
[Bootstrap](#bootstrap). A released binary reports its tag rather than a sha:

```bash
3ngram-hook --version
# 3ngram-hook 3ngram-hook-v1.0.0
```

## Bootstrap

The briefing and precheck hooks need an API key to read from the REST API.
Without one they make no requests and exit 0. A briefing session event emits
the optional-attribution instruction above so resume or compact cannot retain an earlier
run ID as usable; manual calls without a session ID and precheck stay silent.

1. **Create an API key** at https://app.3ngram.ai/settings/api-keys. The full
   key is shown once (format: `3ng_<prefix>_<secret>`). Copy it immediately.
2. **Tell the hook about it**, either:
   - Export `THREENGRAM_API_KEY=3ng_…` in your shell profile or the `env` block
     of `~/.claude/settings.json`, or
   - Write the key to `~/.config/3ngram/api-key` (one line, no quotes).
3. **Verify** the pipeline:
   ```bash
   3ngram-hook verify
   # 3ngram-hook verify
   #   API base: https://api.3ngram.ai
   #   API key:  3ng_abcd… (N chars)
   #   briefing: 200
   # OK — briefing pipeline is configured.
   ```
   Exit codes: `0` configured + reachable, `1` no key, `2` unreachable / key
   rejected (401) / service unavailable (503).

The X-API-Key chain (`apps/server/src/middleware/api-key.ts`) returns `200` for
a valid key, a uniform `401` for missing/unknown/revoked keys, and `503` if the
resolver/DB is unavailable.

## Claude Code plugin

The `3ngram` Claude Code plugin ([`plugins/3ngram`](../../plugins/3ngram/README.md)) bundles these four hooks next to the commitment panel, so installing it is an alternative to the `settings.json` block below. Both can be present: the plugin's copies stand down where the guard can confirm a settings registration covers the event. That is best effort, not exact de-duplication; the limits below say where it cannot tell. Registering the hooks in one place, settings or the plugin, avoids duplicates and the known gaps alike.

- **How.** The plugin runs each hook through `scripts/run-hook`, as `3ngram-hook <subcommand> --via plugin`. With `--via plugin` the binary reads the hook's stdin first and stands its copy down when a settings file (`$CLAUDE_CONFIG_DIR` or `~/.claude`, the project's `.claude/settings.json` and `settings.local.json`, the `settings.local.json` at the repository's main checkout root when the session started in a subdirectory or a worktree and Claude Code reads it there (the root is not the home directory and is the user's; the guard asks `git` for the root, and when git cannot answer quickly no registration counts), the managed settings file and its `managed-settings.d/` drop-ins) already registers the same subcommand for this event instance: the same event, a matcher that matches this instance by Claude Code's rules (an exact `|`/`,` list with each alternative trimmed, otherwise an unanchored regex), the same subcommand family (`stop` and `heartbeat` are one), and enough `timeout` for the subcommand to finish (briefing 10 s, Stop 3 s or 10 s with `THREENGRAM_STOP_NUDGE=1`, close 2 s, precheck 2 s; the registration below meets each). A SessionEnd handler without its own `timeout` gets Claude Code's 1.5 s end budget (or `CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS`), which does not cover `close`. In exec form, `${CLAUDE_PROJECT_DIR}` is substituted before the program is resolved, as Claude Code does. Otherwise it runs exactly as a settings hook would, on the same stdin.
- **Managed policy.** When a managed settings file or drop-in sets `allowManagedHooksOnly`, Claude Code blocks user, project and local hooks but still runs a plugin that policy force-enables, so only a managed registration counts. When an admin source is present that the guard cannot read (a macOS managed preferences profile, a server-managed settings cache that holds a policy, an unreadable managed file, a managed `policyHelper` whose output replaces the managed settings), it may block the settings copy or outrank the files, so no registration counts and the plugin copy runs.
- **Project settings follow the session.** Claude Code keeps `CLAUDE_PROJECT_DIR` at the project the session started in, while `/cd` moves where it reads project settings and the hook input's `cwd` follows Claude. The project's `.claude/settings.json` and `settings.local.json` therefore count only while the hook's `cwd` is that starting project; anywhere else only user and managed registrations count.
- **What claims nothing.** A handler field of the wrong JSON kind (a numeric `statusMessage`, a string `once` or `timeout`), an `args` element that is not a string, a `null` or non-string `matcher`, a shell-wrapped or composite command, an env assignment, a command whose program would not start (a path that is gone, a name not on PATH), a handler with any field beyond `type`, `command`, `args`, `timeout` and `statusMessage` (`if`, `async`, `shell`, ...; `once` is allowed, since settings files ignore it), a handler with less `timeout` than its subcommand needs, an exec-form handler (`args` present, even `[]`) whose `command` is not the program itself, `"args": null`, a regex outside the subset JavaScript and Go read alike (no inline flags, escapes or POSIX classes), a matcher with no value to compare (an input without `source`), a hook input over 4 MiB, an unreadable settings file, a `"timeout": null`, and `disableAllHooks` in effect (the highest-precedence file that sets it decides, so a project or local `false` re-enables a user file's hooks). In each case the plugin copy runs: a duplicate run is the failure mode the hooks already tolerate, a missed one is not.
- **What it cannot see.** A `--settings` flag, which can only cause a duplicate run. A `--setting-sources` flag or an Agent SDK `settingSources` option that leaves out a source: the guard still reads that source's file, so it can stand down for a registration Claude Code never loaded and the hook does not run; with either, register the hooks in one place. A repository root whose ownership cannot be read: its local file never counts, though one that disables hooks still blocks. Shell-form registrations that use a path placeholder (`"${CLAUDE_PROJECT_DIR}"/...`) claim nothing. A settings file Claude Code rejects for an unrelated invalid value (`"model": 5`): its 3ngram hook still counts, though Claude Code runs without that file once you dismiss the settings error, so fix the error rather than continue past it ([#270](https://github.com/B3dmar/3ngram/issues/270)).
- **SessionEnd budget.** Claude Code gives every SessionEnd hook one shared 1.5 s budget, raised only by a settings-file `timeout` or `CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS`; the plugin's own `timeout` does not raise it. With the plugin as the only registration, a slow close can be cut short, and the session then ends by lease expiry instead of an explicit close. Set `CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS=5000` (for example in the `env` block of `settings.json`) to give it room ([#270](https://github.com/B3dmar/3ngram/issues/270)). Server-managed settings that a `-p` or SDK run applies without caching them, a policy delivered after the session started, and managed settings an embedding host (Claude Desktop, an IDE extension, an Agent SDK app) passes as parent settings are invisible too. If such a policy sets `allowManagedHooksOnly` while force-enabling the plugin, the guard can stand down for a settings copy that policy blocks. No documented signal tells a hook that a host supplied policy, so these remain known limits.
- **Windows.** Not supported in this version: there is no Windows build of `3ngram-hook`, and the guard targets macOS and Linux. The plugin's hooks use shell form, which Claude Code runs through Git Bash on Windows, so the shim finds no binary and exits quietly; without Git Bash, Claude Code falls back to PowerShell, which cannot run the shim and reports a hook error.
- **Older binaries.** The shim asks `3ngram-hook capabilities` for `via-plugin` first and does nothing without it, so a build from before the guard never runs a second copy. Without `3ngram-hook` on PATH the plugin's hooks are silent.

## Claude Code hooks

Claude Code reads its hooks from `~/.claude/settings.json` (or a project
`.claude/settings.json`) under the top-level `hooks` key. `SessionStart` matches
on the activation source; `Stop` and `SessionEnd` take no matcher, so the
`matcher` key is omitted for them.

```json
{
  "hooks": {
    "SessionStart": [
      {
        "matcher": "startup|resume|clear|compact|fork",
        "hooks": [
          { "type": "command", "command": "3ngram-hook briefing", "timeout": 10 }
        ]
      }
    ],
    "PreToolUse": [
      {
        "matcher": "Edit|Write|NotebookEdit",
        "hooks": [
          { "type": "command", "command": "3ngram-hook precheck", "timeout": 2 }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          { "type": "command", "command": "3ngram-hook stop", "timeout": 5 }
        ]
      }
    ],
    "SessionEnd": [
      {
        "hooks": [
          { "type": "command", "command": "3ngram-hook close", "timeout": 5 }
        ]
      }
    ]
  }
}
```

`timeout` is per hook, in seconds. `close` self-limits its POST to 1 s, so it
fits the SessionEnd budget whether or not the per-hook `timeout` raises it.
Register `Stop`, **not** `SubagentStop`. `3ngram-hook heartbeat` remains a valid
alias, so an existing registration needs no edit.

### Enabling the Stop nudge (Claude Code)

**Deprecated.** The validation phase is over: the nudge did not meet its bar and
will be removed ([Deprecation](../../docs/concepts/session-continuity.mdx#deprecation)).
Leave `THREENGRAM_STOP_NUDGE` unset. The recipe below stays only for an
existing opt-in until then.

Claude Code was the **one registered harness** for the nudge's validation phase.
The subcommand does not change — the flag does. Raise the `Stop` timeout,
because the armed path makes three short calls (`begin`, the prompt render,
`complete`) on top of the 2 s heartbeat:

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          { "type": "command", "command": "3ngram-hook stop", "timeout": 10 }
        ]
      }
    ]
  },
  "env": {
    "THREENGRAM_STOP_NUDGE": "1"
  }
}
```

Read [Stop nudge (default-off)](#stop-nudge-default-off) — including the
validation checkpoint — before turning this on. Leave the flag unset and the
registration above behaves exactly as it does today.

## Codex hooks

Register the binary in `~/.codex/hooks.json` after installing it on your
`PATH`. Codex requires the JSON `additionalContext` output that this binary
emits for `PreToolUse`; plain stdout is intentionally ignored for that event.

`--agent codex` rides the command itself: the natural key needs the harness
name, and a hook registration is the one place that knows for certain which
harness will run the binary.

```json
{
  "hooks": {
    "SessionStart": [
      {
        "matcher": "startup|resume|clear|compact",
        "hooks": [
          {
            "type": "command",
            "command": "3ngram-hook briefing --agent codex",
            "timeout": 10,
            "statusMessage": "Loading 3ngram briefing"
          }
        ]
      }
    ],
    "PreToolUse": [
      {
        "matcher": "apply_patch|Edit|Write",
        "hooks": [
          {
            "type": "command",
            "command": "3ngram-hook precheck",
            "timeout": 2,
            "statusMessage": "Checking 3ngram memory"
          }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "3ngram-hook stop --agent codex",
            "timeout": 5,
            "statusMessage": "Refreshing 3ngram session"
          }
        ]
      }
    ],
    "SessionEnd": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "3ngram-hook close --agent codex",
            "timeout": 3
          }
        ]
      }
    ]
  }
}
```

Codex's SessionEnd allows up to 3 s (1 s by default); the `close` POST gives up
at 1 s regardless. Restart Codex, then use `/hooks` to review and trust the hook
definition.

### Stop nudge on Codex — not supported (deprecated)

The Codex continuation envelope **ships** in this binary: `deriveAgent` resolves
`--agent codex`, and `continuationEnvelope` emits the portable
`{"decision":"block","reason":…}` without Claude's universal extras (Codex has no
`hookSpecificOutput` on Stop). The blank-`reason` guard exists specifically for
Codex, where an empty reason is a hook *failure* rather than a no-op.

**Registration here is deliberately not documented, and will not be.** The
concept page's rollout was "one project, one harness, default-off", and Claude
Code was that harness for the validation phase — so there is no
`THREENGRAM_STOP_NUDGE` recipe on this page. The reason is specific rather
than procedural: Codex has **no built-in continuation cap**
(openai/codex#37937), so an ungated triage there
is an infinite turn loop rather than an annoyance, and openai/codex#20783 is a
known caveat where a blocking continuation can fail with an invalid message id.
The hook's own cap (one injection per attempt, held server-side) is what would
make it safe, and measuring that is exactly what the validation bar is for.

Do **not** enable the flag on a Codex registration: the bar in
[`session-continuity.mdx`](../../docs/concepts/session-continuity.mdx) was not
met, and the nudge is deprecated.

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `THREENGRAM_API_BASE` | `https://api.3ngram.ai` | REST API base URL (preferred) |
| `THREENGRAM_API_URL` | (fallback for `THREENGRAM_API_BASE`) | Legacy alias |
| `THREENGRAM_API_KEY` | (none) | API key for `X-API-Key` auth |
| `THREENGRAM_SCOPE` | `personal` | Scope for briefing/search (`personal`/`work`/…) |
| `THREENGRAM_BRIEFING_KIND` | (auto) | Briefing selector: `all`, `scope`, or `project` |
| `THREENGRAM_AGENT` | (auto) | Harness name for the session natural key (kebab-case). `--agent` on the subcommand wins; Claude Code is auto-detected; anything else falls back to `unknown-agent` with a one-time stderr note |
| `THREENGRAM_HOOK_ROLE` | (none) | Set to `subagent` to suppress the briefing auto-pull and every session-lifecycle call |
| `THREENGRAM_STOP_NUDGE` | `0` | Set to **exactly** `1` to enable the [Stop debrief nudge](#stop-nudge-default-off). Anything else (including `true`) leaves Stop heartbeat-only. Deprecated: leave it unset; the nudge will be removed |
| `THREENGRAM_HOOK_DEBUG` | `0` | Set to `1` to dump payloads to `/tmp/3ngram-hook-debug/` |
| `THREENGRAM_PRECHECK_DISABLE` | `0` | Set to `1` to disable the PreToolUse surfacing |
| `THREENGRAM_PRECHECK_LIMIT` | `3` | Max memories surfaced by precheck |
| `BRIEFING_MAX_TOKENS` | `2000` | Token budget for briefing output |

API key lookup order: `THREENGRAM_API_KEY` env →
`$XDG_CONFIG_HOME/3ngram/api-key` → `~/.config/3ngram/api-key`.

When the hook runs from a secondary git worktree it suppresses the briefing
auto-pull — and every session-lifecycle call — so an orchestrator's sub-agents
inherit context without re-pulling and never open, lease or close a row of their
own (also via `THREENGRAM_HOOK_ROLE=subagent` for Task-dispatched sub-agents that
inherit the main worktree cwd).

## Local development

```bash
export THREENGRAM_API_BASE=http://localhost:3000
export THREENGRAM_API_KEY=3ng_localdevkey
3ngram-hook verify
```

## Releasing

Hook releases are **independent of the npm `v*` series**. `cmd/` sits outside
the pnpm workspace, so changesets never version or tag the hook: the only way to
cut a hook release is to push a `3ngram-hook-v*` tag by hand. The series
started with `3ngram-hook-v1.0.0` on 2026-10-29; bump it deliberately, and
never move or reuse a tag: the repo's tag ruleset only protects `v*`, so
nothing stops a `3ngram-hook-v*` tag from being moved, and the archives already
published under that name would then no longer match the commit it points at.

Push a `3ngram-hook-v*` tag to trigger
[`.github/workflows/release-3ngram-hook.yml`](../../.github/workflows/release-3ngram-hook.yml):
it cross-compiles linux/darwin × amd64/arm64, generates `checksums.txt`
(sha256), and uploads to a GitHub Release. The tag is embedded via
`-ldflags="-X main.version=..."`.

```bash
git tag 3ngram-hook-v1.0.0
git push origin 3ngram-hook-v1.0.0
```

`workflow_dispatch` runs the build + checksum steps without publishing.

The Claude Code plugin installs a pinned release: `plugins/3ngram/hook-release.json`
names one tag and the sha256 of each of its four archives, and `/3ngram:setup`
compares the download with those digests, never with `checksums.txt`. After a
release is published, run `scripts/check-hook-pin.sh --update` and commit the new
pin. Until then the daily `hook-pin` workflow fails, as it does whenever a pinned
digest differs from the release's archive.
