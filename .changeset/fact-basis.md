---
'@3ngram/schema': minor
'@3ngram/db': minor
'@3ngram/core': minor
'@3ngram/server': minor
---

**Facts carry a writer-declared basis** (issue #436). `remember` facts and fact import accept an optional `basis` (`stated`, `observed` or `inferred`, `factBasisSchema`), stored once at insert; an omitted one is NULL, meaning unknown, with no backfill. Accepting a fact proposal records `stated`. `GET /api/v1/export` rows in `facts` carry `basis`. The `confidence` input is now described as the writer's probability that the value is correct, self-reported and uncalibrated. No tool returns `basis` yet, and the supersede rule is unchanged.

**Migration 0061** adds `facts.basis` and `facts_basis_check`. It takes an ACCESS EXCLUSIVE lock on `facts` and scans it once to validate the CHECK. Run it before the new server and workers deploy, because their inserts and the export name the column. If it cannot get the lock within 5 s it fails, rolls back and can simply be run again.
