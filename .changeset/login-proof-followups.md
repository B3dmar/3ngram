---
"@3ngram/core": minor
---

Follow-ups to the consent account picker (#583):

- `verifyLoginProof` is no longer exported from `@3ngram/core/auth`. A transport redeems a login proof with `redeemLoginProof`, which also compares the password fingerprint; `verifyLoginProof` alone compares nothing. Nothing in the engine or the platform imported it.
- `verifyAccessToken` refuses a token whose JOSE `typ` is the login proof's, as defence in depth: a proof's audience already differs from the resource's.
