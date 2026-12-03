---
'@3ngram/db': minor
'@3ngram/core': minor
'@3ngram/worker': minor
---

Authorization codes are now cleaned up, and the lookups that find an account's
codes are indexed (#572).

- Migration 0055 adds `oauth_codes_user_id_idx` and the partial
  `oauth_codes_actor_user_id_idx`. Account erasure, a client disconnect, a
  password reset and a password change that revokes grants no longer scan the
  whole table. The indexes are built inside the migration, which blocks consent
  and code exchange on that table for the length of the build.
- The worker's daily `gc-clients` pass now also deletes authorization codes
  that expired more than a day ago, used or not, through the new
  `auth_purge_expired_oauth_codes` function: at most 1,000 a call and 20,000 a
  pass. It skips rows another transaction holds. `GcClientsResult` gains
  `purgedCodes`, and a custom `GcClientsRepo` must implement
  `purgeExpiredOauthCodes`.

Operators: apply `packages/db/provision-roles.sql` after the migration, as for
every resolver. Until the runtime role holds EXECUTE on the new function, the
`gc-clients` pass fails and is retried, and nothing else is affected.
