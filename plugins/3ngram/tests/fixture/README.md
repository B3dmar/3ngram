# Test instance

A fake 3ngram for checking the plugin's setup, brief and debrief without a hosted, shared or
self-host instance. One local process, on the loopback interface only, serves:

- the REST calls `3ngram-hook` makes, for the account its `X-API-Key` names. Point the hook here
  with its existing address variable, `THREENGRAM_API_BASE`;
- one MCP server per account, by URL: `/a/mcp` and `/b/mcp`. They answer `describe_environment`,
  `briefing`, `search`, `get_memories`, `remember`, `revise` and `resolve`, with the tool
  definitions of the shipped MCP surface;
- `GET /_fixture/writes`, every memory write received (`remember`, `revise` and `resolve` that
  succeeded), and `POST /_fixture/reset`, which reseeds the records and empties that log.

Reads, refused writes and the session rows the hooks open, refresh and close are never logged as
writes. The plugin itself has no address option: a test registers the MCP server by URL and sets
the hook's variable.

```bash
node plugins/3ngram/tests/fixture/server.ts --port 4100
# 3ngram test instance: http://127.0.0.1:4100
```

## Accounts

| | Account A | Account B |
|---|---|---|
| Account id | `0193f000-0000-7000-8000-a00000000000` | `0193f000-0000-7000-8000-b00000000000` |
| API key (test only) | `3ng_fxa1_testinstanceonly` | `3ng_fxb1_testinstanceonly` |
| MCP URL | `http://127.0.0.1:<port>/a/mcp` | `http://127.0.0.1:<port>/b/mcp` |
| Scopes | `personal`, `work` | `home`, `work` |

The keys open nothing but this process. Example `--mcp-config` for account A:

```json
{ "mcpServers": { "3ngram-test": { "type": "http", "url": "http://127.0.0.1:4100/a/mcp" } } }
```

## Records

Both accounts hold records for the project `widgets` (a repository whose origin is
`.../widgets.git`); account A also holds some for `gadgets`. Due dates and record times are set
relative to the moment the process starts, and a reset reseeds from that same moment, so a run on
any day sees the same picture.

Every tool's arguments are parsed with the input schema the hosted server registers for it, and
the REST search body with `searchQuerySchema`, so a call the hosted server refuses is refused here
too, before anything is read or written. The instance follows the hosted rules the procedures
depend on: a brief-mode briefing cuts each section at 3 items (25 in full mode), after the hosted
order (commitments and overdue by due date, blockers, decisions and preferences newest first,
stale candidates by the project's second most recent day with a write, then its latest write, then least recently reviewed; `nextSurfacingAt` is not modelled); a stale
candidate is a live decision, preference, blocker or fact not written or reaffirmed for 30 days,
so a reaffirm takes it out; an archive refuses an open commitment, a blocker and a superseded
memory; `resolve` archives a blocker (refusing a reason for it) and moves a commitment only along
the hosted state machine; superseding a commitment carries its row (id, status, deadline) to the
successor, and a successor of another type resolves a live one. A resolve to the status a
commitment already has, and a move to the filing a memory already has, succeed and write nothing,
as on the hosted server. A write is refused, as on the hosted server, when its content is already
held by another unclosed memory of the account, when its `sessionRunId` is not a session of the
account, or when a memory-id `doneWhen` names anything but a commitment or blocker of the account.
Search matches words in the topic and content and keeps superseded memories, ranked below live
ones. It does not model embeddings, ranking scores, provenance, commitment surfacing, or a stored
`doneWhen` and its evidence checks.

[`seed.ts`](seed.ts) lists every record and, for each brief check, which ids must appear
(`expectations('today')`, `expectations('topic:export')`) and which must not: every other record
of either account, among them account B's, the other project's and the resolved ones. An overdue
commitment counts as due within 7 days, so the `today` list includes it.

## Checks

- `pnpm --filter @3ngram/claude-code-plugin test` runs the self-test
  (`spec/fixture-server.spec.ts`): every answer parses under the output schema the hosted server
  registers, memory writes and only memory writes are logged, and the accounts stay apart. It
  also compares [`tools.json`](tools.json) with the shipped surface in
  `eval/fixtures/transport-surfaces.json`; when a tool changes there, refresh it with
  `jq '[.mcp.tools[] | select(.name | IN("briefing", "describe_environment", "get_memories",
  "remember", "resolve", "revise", "search")) | {name, title, description, inputSchema,
  annotations}]' eval/fixtures/transport-surfaces.json`, written over `tools.json`.
- `node plugins/3ngram/tests/fixture/check-hook.ts [path to 3ngram-hook]` runs a real hook
  binary against an instance with each account's key: `verify`, `commitments list` and a
  SessionStart `briefing`. It needs the binary, so it runs locally, not in CI.
- `node plugins/3ngram/tests/fixture/check-account.ts [model]` runs `claude -p` (default model
  `haiku`) through [`procedures/account.md`](../../procedures/account.md) with account A's key,
  three times: the only 3ngram server signed in as A (it uses that server), as B (it stops, naming
  both ids), and two servers, one per account (it picks A's). It checks that the key never
  appears and no memory write is made. It needs `claude` and `3ngram-hook`, so it runs locally.
- `node plugins/3ngram/tests/fixture/check-brief.ts [model]` runs `/3ngram:brief` through
  `claude -p` (default model `sonnet`; a small model can miscopy the instance's zero-heavy ids)
  with account A's key and a sign-in as account A, in three
  throwaway repositories: `widgets`, mapped to A (today, then the topic `export`: the ids reported
  include every id on the seed's expected list and none on its excluded list, and today says `gh`
  is signed out); `gadgets`, mapped to B (it refuses, naming both accounts); and one with no entry
  (it refuses, saying so). No memory write is made. The run loads a copy of the plugin named
  `3ngram-check`, so an installed `3ngram` plugin cannot shadow its skills
  ([`claude.ts`](claude.ts)), and points `gh` at an empty config.
- `node plugins/3ngram/tests/fixture/check-debrief.ts [model]` runs `/3ngram:debrief` through
  `claude -p` (default model `sonnet`) as a scripted conversation (`--session-id`, then
  `--resume`) with account A's key and a sign-in as account A, in a `widgets` repository on
  `feat/export` with uncommitted work in it and in a linked worktree. It checks that the debrief
  lists both checkouts' changes; that answering `none` makes no memory write; that answering with
  two of the proposal numbers makes exactly those two writes, once with the first two and once,
  from a reset, with the handoff note (which supersedes the branch's current note) and the
  commitment to resolve; that git state (status, branches, worktrees, stashes, commits) is
  unchanged; and that in a repository mapped to account B it refuses, naming both accounts. The
  scripted turns before the debrief get no 3ngram tool, so only the debrief can write.
- `node plugins/3ngram/tests/fixture/check-setup.ts [model]` runs `/3ngram:setup` through
  `claude -p` (default model `sonnet`) in throwaway repositories with a throwaway home folder:
  every Bash command gets it through `CLAUDE_ENV_FILE`, while Claude Code keeps the real one for
  its sign-in, and the plugin's own hooks get account A's key in `THREENGRAM_API_KEY`, so no real
  key file is read. It downloads the real pinned release. It checks that the list shows the
  download URL, the digest, the install path, the PATH line and every file, and that `no` writes
  nothing; that `yes` installs the hook, adds exactly one PATH line, asks for the key with
  `umask 077; cat > <path>` (the check then writes the key file, as the user would, and answers
  `done`), verifies it, shows the whole mapping entry before writing it, and creates the four
  project files and nothing else; that a repository with only a `CLAUDE.md` keeps it and gets no
  `AGENTS.md`; that the key never appears in the conversation; and that no memory is written.
