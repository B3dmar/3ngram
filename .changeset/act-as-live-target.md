---
"@3ngram/db": minor
"@3ngram/core": patch
"@3ngram/server": patch
---

Closes the act-as gate (#568); a deployment may now supply `resolveActAs`. When the hook's second answer at consent no longer returns the account, the engine deletes only the code it just minted (new `deleteOauthCode(userId, codeHash)` in `@3ngram/db`) instead of ending every grant the login holds on the account, so a hook that wrongly answers no costs one approval and no live connector. The refusal log line gets its own `reason`, `account_withdrawn`; the response is unchanged. The engine's check that the target account is live is now a stated, tested contract: a deleted or erased account the hook still returns gets `403 access_denied` and no code. The hook's contract is written out on `Extension.resolveActAs` and `ActAsResolver`: return only accounts with a verified email, answer from committed state (no cache, no lagging replica), throw on an internal error, and call `revokeActorGrant` after the withdrawal commits, not inside its transaction. The engine does not ask the hook at refresh. No migration.
