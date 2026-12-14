---
"@3ngram/db": patch
---

The daily idle-client cleanup can no longer deadlock with a disconnect, a password reset or an account erasure over a collected client's authorization codes (#572). Migration 0057 adds `auth_lock_collectable_client_codes`, a `SECURITY DEFINER` function that picks the named clients the cleanup can still remove, locks their rows (so no code can join them), locks their codes in id order and returns their ids. `deleteClients` runs it and the delete in one transaction and deletes only the picked clients, so the cascade finds every code it takes already locked instead of taking them in scan order. A client with a sign-in in flight, or one that becomes removable after the pick, waits for the next pass.

Operators: apply `packages/db/provision-roles.sql` after the migration, as for earlier resolver functions: it grants the runtime role EXECUTE on the new function. Until then the cleanup pass fails before it deletes any client, and nothing else is affected.
