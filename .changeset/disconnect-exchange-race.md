---
"@3ngram/db": patch
"@3ngram/core": patch
---

Disconnecting a client now also ends a grant that was on its way (#573). A code exchange that had consumed its code just before the disconnect could still commit a new token pair afterwards: the disconnect only marked unused codes as used, which changes nothing for a code already consumed. `revokeClientForUser` now takes the account-lifecycle lock first and deletes every code the account holds for the client, consumed or not. The exchange takes the same lock and refuses when its code row is gone, so it either committed before the disconnect (and its pair is revoked) or gets `invalid_grant`. Other accounts' codes and grants for the same client are untouched. A disconnect now waits for an account erasure, a code exchange or a refresh rotation of the same account that is in flight, where it used to run beside them.
