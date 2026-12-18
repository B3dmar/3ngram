---
'@3ngram/schema': minor
'@3ngram/db': patch
'@3ngram/core': minor
'@3ngram/server': minor
---

`review_proposals` lists evidence resolution proposals (issue #662) through the new output V5.
- A resolution record is now a union on `source`. A `closer` record is the shipped record plus `source`. An `evidence` record carries the `doneWhen` reference checked, the done state observed and when it was observed, and has no run or probability.
- Accepting an evidence proposal resolves the commitment with the evidence as its resolution reason, for example `PR B3dmar/3ngram#660 merged 2026-12-16` (`evidenceResolutionReason` in `@3ngram/schema`).
- Rejecting one marks it rejected and leaves the commitment open.
- The input, the tool description and the shipped V4 schema are unchanged.
- `resolveCommitmentByMemoryId` takes an optional resolution reason.
- The `resolution_proposals` row types its `source` and `evidenceState`.
