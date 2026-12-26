---
"@3ngram/schema": minor
"@3ngram/db": minor
"@3ngram/core": minor
"@3ngram/server": minor
"@3ngram/sdk": minor
---

Ranked search (MCP `search`, REST `POST /api/v1/search`, SDK) reports `archivedMatches: {count, capped}` on the first page when neither `status` nor `asOf` is passed: how many archived memories match the query's text under the same filters, counted to 20. No archived row is returned; repeat the search with `status: "archived"` to read them.
