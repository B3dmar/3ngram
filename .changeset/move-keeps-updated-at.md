---
'@3ngram/db': patch
'@3ngram/server': patch
---

A refile (`revise` with `kind: "move"`) no longer sets `updated_at` (#593). The
tool already said it leaves dates untouched, but the bump made every refiled
memory count as fresh: it left the stale section of the briefing and the
forgetting pass's candidates for 30 days. The `revise` audit event still
records when a memory was moved.

Two visible effects. A memory's `updatedAt` in exports and briefings now
reports its last lifecycle change or embedding write-back, not its last refile.
And a refile no longer reopens a dismissed or rejected forgetting verdict; a
reaffirm still does.
