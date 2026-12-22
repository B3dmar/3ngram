---
"@3ngram/db": patch
---

Lock parent `memories` rows (`FOR KEY SHARE`, ordered by `memories.id`) before acquiring `commitments` row locks in `sweepCommitments` and `transitionCommitment`, matching `proposals-apply`, `memory-disposition`, and `evidence-proposals` to eliminate `40P01` deadlocks via `memory_events_memory_fk`. Add a sibling TLA+ lock-order model (`packages/db/src/MemoryLockOrder.model/`) with zero-JVM `\* src:` anchor checks and two-connection Postgres barrier tests.
