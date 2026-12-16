---
'@3ngram/schema': minor
'@3ngram/db': minor
'@3ngram/config': patch
'@3ngram/server': minor
---

Storage for commitment done-conditions (issue #662). Migration 0059 adds `commitments.done_when`, an optional explicit done-condition: a GitHub issue or pull request URL, or the memory id of a commitment or blocker. The value rule is `doneWhenSchema` in `@3ngram/schema`. `resolution_proposals` gains a `source` (`closer` for every existing row, or `evidence`) and the evidence columns `evidence_reference`, `evidence_state` and `evidence_observed_at`. `session_run_id` and `probability` are now required only for closer rows, which a generated CHECK enforces. A new unique index means a rejected evidence proposal is never staged again for the same commitment, reference and state. Account erasure clears `done_when` and the evidence reference. The account data export now includes `doneWhen` on commitments, and `source` plus the evidence fields on resolution proposals. No tool or route writes these columns yet, and only the export reads them.
