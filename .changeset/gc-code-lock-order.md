---
"@3ngram/db": patch
---

The daily idle-client cleanup can no longer deadlock with a disconnect, a password reset or an account erasure over a collected client's authorization codes (#572). Migration 0057 adds `auth_lock_collectable_client_codes`, a `SECURITY DEFINER` function that locks, in id order, the codes of the named clients the cleanup can still remove; `deleteClients` runs it and the delete in one transaction, so the cascade finds those rows already locked instead of taking them in scan order.

Operators: apply `packages/db/provision-roles.sql` after the migration, as for earlier resolver functions: it grants the runtime role EXECUTE on the new function. Until then the cleanup pass fails before it deletes any client, and nothing else is affected.
