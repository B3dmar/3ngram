---
'@3ngram/db': patch
---

The briefing's stale candidates are now ordered by project activity before age. Projects rank by their second most recent day with a recorded memory, so a single new day of writes does not make a retired project count as active that day. Inside a project the most stale memory leads, so dormant projects no longer fill the bounded list. `count` and `hasMore` are unchanged, and the forgetting pass keeps its own order.
