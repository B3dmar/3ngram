---
"@3ngram/schema": minor
"@3ngram/db": minor
"@3ngram/core": minor
"@3ngram/server": minor
---

`GET /api/v1/commitments/done-when` (issue #662) lists the caller's open and waiting commitments that have a `doneWhen`, oldest `updatedAt` first, at most 25 per page, with a `nextCursor` to continue on the next read. It returns ids, statuses and the stored reference, never content, and is what the local evidence check reads.
