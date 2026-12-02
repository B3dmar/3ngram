---
"@3ngram/db": patch
"@3ngram/core": patch
"@3ngram/server": patch
---

A password reset now also revokes the live OAuth tokens the login authorized for other accounts and deletes the pending authorization codes it holds or minted (migration 0051, #567). Nothing approved with the old password can mint after the reset: the token exchange takes a shared lock on the account's and the actor's user rows and refuses when the code row is gone, and the consent POST mints a code only while the password it verified is still the login's current one (otherwise it answers like a wrong password). `@3ngram/core/auth` adds `verifyLogin`, `VerifiedLogin` and `CredentialChangedError`. Run the migration before deploying; it replaces `auth_reset_password` and adds no table or column.
