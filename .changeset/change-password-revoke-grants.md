---
"@3ngram/db": minor
"@3ngram/schema": minor
"@3ngram/core": minor
"@3ngram/server": minor
---

A password change can now also disconnect every connected app (#571). `POST /auth/change-password` accepts an optional boolean `revokeOauthGrants`. When true, the same transaction that changes the password also revokes the login's live OAuth tokens and deletes its authorization codes, its own and those it authorized for other accounts, as a password reset always does. Absent or false, a password change behaves as before and connected apps stay connected. API keys are not touched either way; a reset is still the path that revokes everything.

Operators: migration `0054` adds the `auth_revoke_login_grants` function, and `provision-roles.sql` grants the runtime role EXECUTE on it. Apply the role provisioning after migrating, as for earlier resolver functions; until then a change-password request that sets the flag fails and changes nothing, and requests without it are unaffected.

`changePasswordAndRevokeOthers` (core) takes an optional `{ revokeOauthGrants }` and `rotatePasswordAndRevokeOthers` (db) an optional fifth argument.
