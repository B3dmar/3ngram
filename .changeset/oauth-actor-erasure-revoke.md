---
"@3ngram/db": minor
---

Account erasure now revokes the live OAuth tokens the erased login authorized for other accounts (issue #506, step 2a). This is the one cross-tenant write in an erasure, so it goes through a narrow `SECURITY DEFINER` function, `auth_revoke_actor_oauth_tokens` (migration 0049). The function acts only on a login already erased in the calling transaction and refuses a caller bound to another account. It soft-revokes rows and returns a count, never rows. `provision-roles.sql` grants EXECUTE on it to the runtime role, so re-run it after migrating; without the grant, account deletion fails. The count is included in `AccountErasureResult.oauthTokensRevoked`. Nothing sets an actor yet, so erasure removes nothing more today.
