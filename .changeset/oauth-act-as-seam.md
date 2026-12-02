---
"@3ngram/server": minor
"@3ngram/core": minor
"@3ngram/schema": minor
---

Add the optional `resolveActAs` hook to the server `Extension` (#506). When a deployment supplies it, the consent POST accepts an optional `account` id: after the credential check the server re-resolves the accounts the login may authorize and mints the code for that account, with the login recorded as the grant's actor. An account the hook does not return, an unknown id and a deployment with no hook all get `403 access_denied` and no code. Without `account` the flow is unchanged, and self-host behaviour does not change. `@3ngram/core/auth` exports `resolveConsentSubject`, `ActAsResolver`, `ActAsTarget` and `ConsentSubject`. A granted account that has since been deleted gets the same refusal. The issuance observer passed to `createOAuthServerProvider` can no longer fail an exchange that has already committed (#548).
