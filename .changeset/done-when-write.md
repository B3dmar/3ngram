---
'@3ngram/schema': minor
'@3ngram/db': minor
'@3ngram/core': minor
'@3ngram/server': minor
---

`remember` and `revise` accept a commitment's `doneWhen` (issue #662): a GitHub issue or pull request URL of one exact shape, or the memory id of a commitment or blocker in the same account. A memory id that names nothing of the caller's is rejected as invalid input with one fixed message, the same for another account's id as for a missing one, and the whole write rolls back. `revise` now also accepts `dueAt`. On a commitment successor, an omitted `dueAt` or `doneWhen` keeps the carried value, `null` clears it, and a value replaces it. Promoting a memory into a commitment sets both. A value on a non-commitment is rejected on both tools, and `null` is accepted on any type. REST takes the same fields on `POST /api/v1/memories` and `POST /api/v1/memories/{id}/revise`.
