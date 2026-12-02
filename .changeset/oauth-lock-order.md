---
"@3ngram/db": minor
"@3ngram/core": patch
"@3ngram/server": patch
---

Follow-ups from the review of the password-reset fix (#574). Minting an authorization code now also reads the subject account's `users` row `FOR SHARE`, after the login's, so a password reset of the account a code is minted for is ordered against the mint, as it already was against the exchange. Account erasure and client disconnect now lock an account's authorization codes in id order before they delete or burn them, the order the reset and `revokeActorGrant` use, so two of them can no longer deadlock on shared code rows. `AuthorizeCodeGrant.login` in `@3ngram/core` is now required, so no caller can skip the current-password check by leaving it out. The `@3ngram/db` minor also covers the exports added with the reset fix (`CredentialChangedError`, `VerifiedLogin`, the `login` parameter of `insertOauthCode`), which shipped under a patch bump. Doc comments corrected; no migration.
