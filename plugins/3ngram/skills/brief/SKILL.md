---
name: brief
description: Read-only 3ngram briefing for this repository. With no topic or `today`, the open and waiting commitments due within 7 days, memories to review, open handoff notes and open pull requests, and one starting move; with a topic, the decisions, open commitments and handoff notes that match it. Use at the start of a session or before non-trivial work.
argument-hint: "[today | topic]"
allowed-tools: Read(/${CLAUDE_PLUGIN_ROOT}/procedures/**) Bash(${CLAUDE_PLUGIN_ROOT}/scripts/key-account) Bash(${CLAUDE_PLUGIN_ROOT}/scripts/project-entry) Bash(gh auth status) Bash(gh pr list *)
---

# 3ngram brief

Read-only. Make no memory write (`remember`, `revise`, `resolve`), change no file and run no git
command that writes. The plugin's folder is `${CLAUDE_PLUGIN_ROOT}`.

The request is `$ARGUMENTS`. When it is empty or `today`, do sections 1, 2 and 4. Otherwise it is
a topic: do sections 1, 3 and 4, and skip section 2 entirely.

## 1. Account and project

1. Follow `${CLAUDE_PLUGIN_ROOT}/procedures/account.md`. It gives the 3ngram server to use and the
   key's account. Stop where it stops.
2. Run `${CLAUDE_PLUGIN_ROOT}/scripts/project-entry`. It prints `key=value` lines.
   - `error=not_a_repository`: stop. Say `/3ngram:brief runs inside a git repository.`
   - `entry=none`: stop. Say `This repository (<repo_key>) has no 3ngram entry in <mapping_file>.
     Run /3ngram:setup to add one.`
   - `error=unreadable`: stop. Say `<mapping_file> is not in the form /3ngram:setup writes: one
     entry per line, as the plugin's README shows. Fix this repository's entry, then run this again.`
   - `account_id` differs from the key's account: stop. Say `This repository is mapped to
     account <account_id>; the signed-in account is <key's account>. Nothing was read.`
   - Otherwise use its `scope` and `project` in every call below, and nothing else.

## 2. Today

1. Call `briefing` once: `mode: "full"`, `sectionLimit: 100`,
   `sections: ["commitments", "overdue", "staleCandidates"]`,
   `selector: { "kind": "scope_project", "scope": <scope>, "project": <project> }`.
2. **Due within 7 days**: each item of `commitments` and `overdue` whose `status` is `open` or
   `waiting` and whose `dueAt` is at most 7 days after the briefing's `generatedAt`, overdue ones
   included, each once. Leave out one with no `dueAt`. A commitment's memory id is its
   `memoryId`, not its `id`.
3. **To review**: each item of `staleCandidates`; its memory id is its `id`. When a section of the
   briefing reports `hasMore: true`, end the section that uses it with `(more not shown)`.
4. **Open handoff notes**: call `search` with `order: "chronological"`, `memoryType: "note"`,
   `scope`, `project`, `limit: 25` and no query; while `hasMore` is true, call it again with
   `cursor: <nextCursor>`, at most four calls in all. Keep a hit whose `topic` starts with
   `Handoff: <project> `, whose `superseded` is false and whose `content` does not start with
   `Closed`. When `hasMore` is still true after the fourth call, end the section with
   `(older notes not read)`.
5. **Open pull requests**: run `gh auth status`. When it succeeds, run
   `gh pr list --state open --limit 20 --json number,title,headRefName,isDraft`. When it fails,
   say `gh is not signed in: open pull requests are not shown.`
6. **Starting move**: one line naming the single most useful next action among these items,
   with its memory id or pull request number.

## 3. Topic

1. Call `search`: `query: <the request>`, `memoryTypes: ["decision", "commitment", "note"]`,
   `scope`, `project`, `limit: 25`. When `hasMore` is true, call it once more with the same
   arguments and `cursor: <nextCursor>`; when the second page has `hasMore` true too, end the
   report with `(more matches not shown)`.
2. Keep a decision whose `superseded` is false; a commitment whose `superseded` is false and
   whose `commitmentStatus` is `open` or `waiting`; and a note that is an open handoff note as in
   step 2.4. Leave out every other hit, however well it matches.

## 4. Report

Start with `3ngram brief: <project> (<scope>), account <id>.` Then one heading per section above,
in that order, each item on one line: its topic, then its memory id in parentheses, copied
exactly as the call returned it, all 36 characters; for a
commitment also its status, and its due date when the call returned one; for a handoff note its
branch. A section with nothing says `none`. Report only the items kept above: never add one from
memory or from the conversation, and say nothing about a hit you left out, not even its id.
The report ends with its last section (and a `(more ...)` line when one applies): add no summary,
note or comment after it.
