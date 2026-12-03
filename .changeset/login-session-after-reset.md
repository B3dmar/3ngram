---
"@3ngram/db": minor
"@3ngram/core": patch
---

A password sign-in can no longer keep a session across a reset or password change it raced (#575). The sign-in checks the password and then inserts its session in a separate transaction; a reset that committed in between had already revoked sessions, so the new one survived it. `insertSession` now takes the verified login as an optional fourth argument: with it, the insert reads the user's row `FOR SHARE` and refuses with `CredentialChangedError` unless the stored hash is still the one that was verified. The password operation either waits for the insert and revokes the new session with the rest, or has committed and nothing is minted. `login()` passes the verified login and answers the refusal like a wrong password; `issueSession` takes the handle as an optional third argument. Email verification mints its session without one, as before.
