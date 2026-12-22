---
"@3ngram/schema": minor
"@3ngram/config": minor
"@3ngram/core": minor
"@3ngram/db": minor
"@3ngram/server": minor
---

MCP `search` can name one clearly stronger match that a type or project filter excluded, in a new optional `outsideFilter` field (id, type, topic, score, scope and project; no content). Off by default behind `SEARCH_OUTSIDE_FILTER_HINT_ENABLED`; `hits`, ranking and paging are unchanged, and the pointer never crosses the scope filter.
