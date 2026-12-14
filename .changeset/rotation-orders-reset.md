---
"@3ngram/db": patch
---

A refresh-token rotation now reads the account's `users` row `FOR SHARE` before it revokes the predecessor, as the code exchange already does (#591). A password reset, and a password change that revokes OAuth grants, write that row first, so they now wait for a rotation in flight before their id-ordered token pass instead of meeting it on the token row: the successor pair is revoked inside that pass, which removes a rare deadlock with a concurrent disconnect and the narrow window for a second rotation of the successor. No migration.
