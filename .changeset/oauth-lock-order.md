---
"@3ngram/db": minor
"@3ngram/core": minor
"@3ngram/server": patch
---

Follow-ups from the review of the password-reset fix (#574). Minting an authorization code now also reads the subject account's `users` row `FOR SHARE`, after the login's, so a password reset of the account a code is minted for is ordered against the mint, as it already was against the exchange. Account erasure and client disconnect now lock an account's authorization codes in id order before they delete or burn them, the order the reset and `revokeActorGrant` use, so two of them can no longer deadlock on shared code rows. `AuthorizeCodeGrant.login` in `@3ngram/core` is now required, so no caller can skip the current-password check by leaving it out. A caller that builds an `AuthorizeCodeGrant` without `login` no longer compiles, hence the `@3ngram/core` minor. The minors also cover the exports added with the reset fix under a patch bump: `CredentialChangedError`, `VerifiedLogin` and the `login` parameter of `insertOauthCode` in `@3ngram/db`, and `verifyLogin`, `VerifiedLogin` and `CredentialChangedError` in `@3ngram/core/auth`. Doc comments corrected; no migration.
