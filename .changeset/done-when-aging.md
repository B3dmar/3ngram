---
"@3ngram/schema": minor
"@3ngram/db": minor
"@3ngram/core": minor
"@3ngram/server": minor
---

`briefing` output V6 (MCP and REST, issue #662) adds `pendingProposals`: the proposals `review_proposals` lists as pending, counted by kind (`edge`, `fact`, `resolution`, `retention`) for the whole account in one bounded statement, each count saturating at 1,000. An overdue commitment whose `doneWhen` evidence has a pending resolution proposal carries `pendingResolution` (`reference`, `observedState`, `observedAt`), and the expiry sweep no longer expires such a commitment, so it waits in the overdue section for review. The shipped V5 output schema is unchanged.
