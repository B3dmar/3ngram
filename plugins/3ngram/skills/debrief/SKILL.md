---
name: debrief
description: Close a session with 3ngram. Lists uncommitted work in each checkout of this repository without changing it, proposes the decisions, commitments, blockers and one handoff note to save and the commitments to resolve, and writes only the ones you confirm.
argument-hint: ""
disable-model-invocation: true
allowed-tools: Read(/${CLAUDE_PLUGIN_ROOT}/procedures/**) Bash(${CLAUDE_PLUGIN_ROOT}/scripts/key-account) Bash(${CLAUDE_PLUGIN_ROOT}/scripts/project-entry) Bash(git worktree list *) Bash(git -C * status --short) Bash(git branch --show-current)
---

# 3ngram debrief

Write memory only for the items the user confirms, after showing every one of them. Never
commit, stash, switch or create a branch, add or remove a worktree, or change a file. The
plugin's folder is `${CLAUDE_PLUGIN_ROOT}`.

## 1. Account and project

1. Follow `${CLAUDE_PLUGIN_ROOT}/procedures/account.md`. It gives the 3ngram server to use and the
   key's account. Stop where it stops.
2. Run `${CLAUDE_PLUGIN_ROOT}/scripts/project-entry`. It prints `key=value` lines.
   - `error=not_a_repository`: stop. Say `/3ngram:debrief runs inside a git repository.`
   - `entry=none`: stop. Say `This repository (<repo_key>) has no 3ngram entry in <mapping_file>.
     Run /3ngram:setup to add one.`
   - `error=unreadable`: stop. Say `<mapping_file> is not in the form /3ngram:setup writes. Run
     /3ngram:setup to rewrite this repository's entry.`
   - `account_id` differs from the key's account: stop. Say `This repository is mapped to
     account <account_id>; the signed-in account is <key's account>. Nothing was read or
     written.`
   - Otherwise use its `scope` and `project` in every call below, and nothing else.

## 2. Uncommitted work

Run `git worktree list --porcelain`; each `worktree <path>` line is a checkout. For each, run
`git -C <path> status --short` and report its full path as the list printed it, its branch, and
`clean` or the changed files. Change nothing, and propose nothing about them beyond the handoff note.

## 3. Propose

Run `git branch --show-current` for the branch. Search before proposing, so nothing already held
is proposed again: `search` with `scope`, `project`, `limit: 25` and the words of each candidate.
Then list, numbered from 1, from this conversation only, one proposal per line in the form
`<n>. <kind>: <topic>: <content>`, where `<kind>` is `decision`, `commitment`, `blocker`,
`handoff` or `resolve`:

- **Decisions** taken (`decision`), **commitments** made (`commitment`, with the due date when one
  was stated) and **blockers** met (`blocker`): each a topic and one or two sentences.
- **One handoff note** for the branch: topic `Handoff: <project> <branch>`; content: what was done,
  what is open, and the next step, under 2000 characters.
- **Commitments to resolve**: an open or waiting commitment of this project (`search` with
  `memoryType: "commitment"`; keep hits whose `commitmentStatus` is `open` or `waiting`) that this
  conversation finished. Give its topic and its memory id, copied exactly as the call returned
  it, all 36 characters.

Propose only what this conversation states; never invent an item to fill a kind, and leave out a
kind with nothing to propose, except the handoff note, which is always proposed.

Then ask `Which should I save? Give the numbers, "all" or "none".` and stop until the user answers.

## 4. Write what was confirmed

Write only the numbers the user names; `all` is every one. `none`, or any other answer, writes
nothing: say `Nothing was saved.`

- A decision, commitment or blocker: `remember` with its `memoryType`, `topic`, `content`,
  `scope`, `project` and, for a commitment with a due date, `dueAt` (UTC, ending in `Z`).
- The handoff note: `search` with `order: "chronological"`, `memoryType: "note"`, `scope`,
  `project`, `limit: 25` and no query, paging with `cursor` while `hasMore` is true, at most four
  calls. The branch's current note is the hit whose `topic` is exactly
  `Handoff: <project> <branch>` and whose `superseded` is false. When there is one, `revise` it:
  `predecessorId` its id, `memoryType: "note"`, the same topic, the new content,
  `edgeIntent: "supersedes"`. When there is none, `remember` a `note` with that topic, `scope` and
  `project`.
- A commitment to resolve: `resolve` with its `memoryId` and `status: "resolved"`.

Make each write once, and no other write. Report each with the memory id it returned. When one
is refused, quote the refusal and go on with the rest; never retry it in another form.
