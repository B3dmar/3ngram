---
"@3ngram/db": patch
"@3ngram/core": patch
---

Disabling sign-in is now ordered against email verification (#580, follow-up to #529).

- `disableLogin` takes the per-user email-verification lock, after the account-lifecycle and password-reset locks. Before, disabling an account at the moment its verification link was redeemed could deadlock: one side was aborted with `40P01` and either `/auth/verify-email` answered 500 or the disable failed. Data stayed consistent either way. A verified account was never affected.
- Migration 0053: `auth_retry_unverified_signup` no longer replaces the password or mints a link for an account whose sign-in is disabled. A retry that read the flag just before a concurrent disable could do both. No credential came out of it (no session is minted for a disabled account), but a link was issued while the flag was set. The migration replaces one function body; no table is rewritten or locked.
- `disableLogin` removes the account's verification links on every call, also when the flag was already set, so calling it again clears a link left behind before this fix.
- `insertEmailVerificationToken` (core: `requestEmailVerification`) now throws `LoginDisabledError` for an account whose sign-in is disabled. It used to mint a link that could mark the email verified but never produced a session. Nothing in the engine called it for such an account.

No new exports.
