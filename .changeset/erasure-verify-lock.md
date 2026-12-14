---
"@3ngram/db": patch
---

Account erasure now also takes the per-user email-verification lock, after the account-lifecycle and password-reset locks (the order disabling sign-in uses). An account that never verified its email, erased at the same moment as a signup retry or a verification of one of its links, could deadlock with it (Postgres aborted one side with 40P01); the two now run one after the other (#585). No migration.
