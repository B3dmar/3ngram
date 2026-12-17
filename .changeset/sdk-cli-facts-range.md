---
'@3ngram/sdk': minor
'3ngram': minor
---

`getFacts` in the SDK takes `range: { from, to }` and the CLI gains `3ngram facts --from/--to`, exposing the valid-time window REST and MCP already accept (#145). A malformed range (empty, inverted, or combined with `asOf`) rejects before any request instead of answering live-only with a 200.
