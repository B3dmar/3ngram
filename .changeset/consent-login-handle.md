---
"@3ngram/core": minor
"@3ngram/server": patch
"@3ngram/db": patch
---

The password hash a consent verified no longer leaves core (#574, item 4). `verifyLogin` and `redeemLoginProof` now return a `LoginHandle`: a frozen object that shows the login's `userId` and nothing else. `signLoginProof` and the code grant's `login` take that handle, and core opens it only where the hash is needed (the proof's fingerprint, the code mint's locked comparison). The code grant also refuses a handle whose login is not the one approving it (the actor, or the subject of its own grant). A transport can neither build a handle nor read the hash from one, so it cannot log it or put it in a response, and an object a caller assembles (`{ userId, passwordHash }`) is refused with a `TypeError` where it used to be accepted.

Breaking for code that calls these functions directly: `@3ngram/core/auth` exports the type `LoginHandle` in place of `VerifiedLogin`, and the value `verifyLogin` returns has no `passwordHash`. Pass the returned value on unchanged. `@3ngram/db` still exports `VerifiedLogin` for `insertOauthCode`; nothing changes there apart from a comment that states the READ COMMITTED dependency of the reset, the code mint and the exchange (#574, item 8), which the integration suite now asserts.

No behaviour change over HTTP.
