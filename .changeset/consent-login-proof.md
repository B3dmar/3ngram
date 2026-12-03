---
"@3ngram/core": minor
---

Add the consent login proof to `@3ngram/core/auth`: `signLoginProof` and `verifyLoginProof`, with `passwordFingerprint` and `LOGIN_PROOF_TTL_SECONDS`. A proof is a five-minute RS256 JWT signed with the current `OAUTH_JWKS` key that says a login passed the credential check for one authorization request (client, redirect URI, PKCE challenge, scope, state). It has its own `typ` and audience, so it is never accepted as an access token, and carries a SHA-256 fingerprint of the verified password hash so a caller can refuse it after a password change. Nothing uses it yet: the account picker on the consent page (issue #506) will.
