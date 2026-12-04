---
'@3ngram/db': patch
---

A refile (`revise` with `kind: "move"`) no longer sets `updated_at` (#593). The
tool already said it leaves dates untouched, but the bump made every refiled
memory count as fresh: it left the stale section of the briefing and the
forgetting pass's candidates for 30 days. The `revise` audit event still
records when a memory was moved. Exports now report the `updatedAt` of the last
content or status change, not of the last refile.
