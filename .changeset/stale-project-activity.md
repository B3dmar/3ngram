---
'@3ngram/db': patch
---

The briefing's stale candidates are now ordered by project activity before age. The (scope, project) with the most recently recorded memory comes first, and inside it the most stale memory leads, so dormant projects no longer fill the bounded list. `count` and `hasMore` are unchanged, and the forgetting pass keeps its own order.
