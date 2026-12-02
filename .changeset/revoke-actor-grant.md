---
"@3ngram/db": minor
"@3ngram/core": minor
"@3ngram/server": minor
---

A deployment can now end one login's grants on one account (#568). `revokeActorGrant(accountId, actorUserId)` in `@3ngram/core/auth` revokes the account's live OAuth tokens that the login authorized, on every client, and deletes the pending codes it minted there; the account's own grants and other logins' grants are untouched. Commit the withdrawal so the act-as hook stops returning the account, then call it: the hook is never asked at refresh. The consent POST now asks the hook a second time after the code is minted and deletes the code if the account is gone, so a consent in flight during a withdrawal mints nothing (`AuthorizeCodeGrant.stillGranted`, `ActAsWithdrawnError`). `GET /auth/oauth-clients` and `AuthorizedClientView` add `actorUserIds`, the other logins behind each connected client (empty for a client the account authorized itself). The consent refusal log line adds a `reason` (`account_not_granted` or `account_deleted`); the response is unchanged. No migration.
