---
'@3ngram/schema': minor
'@3ngram/db': minor
'@3ngram/core': minor
'@3ngram/server': minor
---

A commitment's `doneWhen` is now readable (issue #662).
- `briefing` commitment and overdue items carry it, as stored or `null`, through the new briefing output V5.
- `get_memories` items with a commitment row carry it beside `commitmentStatus`, through output V2.
- The shipped V4 and V1 schemas are unchanged.
- REST `GET /api/v1/briefing` and `GET /api/v1/memories/{id}` return it on the same terms, and the OpenAPI document moves to the composed schemas.
- `3ngram-hook commitments show` includes `doneWhen` in the commitment detail. When the server does not send it, the field is `null` and is also listed under `missing`.
