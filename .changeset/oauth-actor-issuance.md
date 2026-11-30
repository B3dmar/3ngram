---
"@3ngram/db": minor
"@3ngram/core": minor
"@3ngram/server": patch
---

Close the issuance-side gaps that must be shut before an OAuth grant can name an acting login (issue #506, step 2a; issue #531). Nothing sets an actor yet, so token behaviour for every grant today is unchanged.

`@3ngram/db`: `insertOauthTokenPair` takes the consumed code's hash as a fifth argument and reads the code's actor inside its own transaction, holding the actor's `users` row `FOR SHARE`. An actor that is hard-deleted or erased mid-exchange now gives `undefined` (mapped to `invalid_grant`) and writes no token rows, where a hard delete used to surface as a foreign-key error (HTTP 500). `rotateOauthRefreshToken` applies the same check to the predecessor's actor. Both now return `IssuedOauthGrant | undefined` (`{ actorUserId }`) instead of a boolean. `NewOauthToken.actorUserId` and `oauthCodeActor` (unreleased) are removed.

`@3ngram/core`: `createOAuthServerProvider` takes an optional `onIssued` callback that receives each successful exchange's `IssuedOAuthGrant` (`{ userId, actorUserId }`).

`@3ngram/server`: the `token.issue` audit row carries the token's account as `userId` and, for a grant made by a different login, that login as `metadata.actorUserId`.
