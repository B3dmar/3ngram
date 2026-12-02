---
"@3ngram/db": minor
"@3ngram/core": minor
"@3ngram/server": minor
---

Direct sign-in can now be disabled for one account (#529). A nullable `users.login_disabled_at` (migration 0052, a catalog-only column add; run it before deploying this server). While it is set, the account's own email and password are refused: `/auth/login` and the OAuth consent credential step answer exactly as for a wrong password, and `/auth/forgot-password` exactly as for an unknown email, issuing no reset. Sessions, API keys and OAuth tokens already issued keep working, and a grant another login authorizes for the account through `resolveActAs` is unaffected. `disableLogin(userId)` and `enableLogin(userId)` in `@3ngram/db`, re-exported from `@3ngram/core/auth`, set and clear the flag; both are idempotent, refuse an erased account, and write a `login.disable` / `login.enable` audit row by id. Disabling also burns the account's outstanding password-reset tokens. `insertPasswordResetToken` now returns whether it stored the token, and `UserRow` gains `loginDisabledAt`. Self-host behaviour is unchanged until the flag is set.
