# @3ngram/core

## 0.27.0

### Minor Changes

- 08a0921: MCP `search` can name one clearly stronger match that a type or project filter excluded, in a new optional `outsideFilter` field (id, type, topic, score, scope and project; no content). Off by default behind `SEARCH_OUTSIDE_FILTER_HINT_ENABLED`; `hits`, ranking and paging are unchanged, and the pointer never crosses the scope filter.

### Patch Changes

- 9100a04: Require an explicit tenant-owned `sessionRunId` to attach, heartbeat, or resurrect a session run on native memory writes (`attachSingleOpen` removed). Omitting `sessionRunId` now behaves like `null`: writes save unattributed without borrowing or refreshing any unrelated open run (including across sole-open foreground runs, `2 -> 1` close/expiry transitions, and `project: null`), resolution/retention proposal acceptance passes `sessionRunId: null`, and `3ngram remember` defaults `sessionRunId` to `null` with a new optional `--session-run-id <uuid>` flag.
- Updated dependencies [9100a04]
- Updated dependencies [08a0921]
  - @3ngram/schema@0.21.0
  - @3ngram/db@0.24.0

## 0.26.0

### Minor Changes

- fbb52a9: Remove the session closer and the Stop-nudge triage logic (session-closer deprecation step 3, issue #673). `@3ngram/core` drops `closeSessionRun`, `dbSessionCloserRepo`, `renderCloserPrompt`, `isCloserEligible`, `selectResolvable`, the `Closer*` types and constants, `beginAgentSessionTriage`, `completeAgentSessionTriage`, `evaluateTriageEntry`, `getSessionTriageAttempts` and their types; `sweepSessions` now only closes lease-expired runs (no `closerEnabled` option, no enqueue port, no `enqueued` count), and `dbSessionSweepRepo()` takes no argument; the stored excerpts are cleared by the db layer's migration `0060`. `@3ngram/llm` drops the `session.closer` and `session.closer.decide` operations and `METERED_GENERATION_OPERATIONS`. `@3ngram/config` drops `loadSessionTriageConfig` and the `SESSION_TRIAGE_*` variables (a deployment that still sets them is unaffected; they are ignored). Resolution proposals, `review_proposals` and the debrief prompt stay.
- f017aeb: Remove the session closer's database layer (session-closer deprecation step 3, issue #673). `@3ngram/db` drops `session-closer.ts` and `session-triage.ts` (`listCloserCandidates`, `CloserCandidate`, `claimSessionTriage`, `finishSessionTriage`, `recordCloserFailure`, `readCloserSession`, `expireStaleExcerpts`, `closerBackoffDelayMs`, `CLOSER_ELIGIBLE_STATUSES`, `beginSessionTriage`, `completeSessionTriage`, `evaluateTriageEntry` and their types); `sweepExpiredLeases` and `sweepFloor` stay, now in `session-sweep.ts`, and return `SweptSession`. Attaching provenance or reopening a run no longer re-arms triage or resets the closer backoff. `last_message_excerpt` leaves the Drizzle schema and every read and write; the export keeps a `lastMessageExcerpt` key that is always `null`. `@3ngram/schema` drops the triage begin/complete and attempts schemas, `closerVerdictSchema`, `sessionCloserJobDataSchema`, `sessionCloserJobId`, `CLOSER_BACKOFF_*`, `SESSION_EXCERPT_TTL_MS` and `MAX_TRIAGE_TURN_COUNT`. `sweepSessions` only closes lease-expired runs: its result loses `excerptsExpired`, and the worker's sweep log line loses that field. **Run migration `0060` before deploying this release:** it sets every stored excerpt to `NULL` and keeps FORCE row level security on `agent_sessions`. It takes a brief exclusive lock on `agent_sessions` and sets `lock_timeout = '5s'` for the migration transaction; if the lock is not granted in time the whole batch fails and rolls back, so retry it off-peak. It does not drop the column, because the previous release's code still names it while the new schema is live ahead of the deploy; the next release drops it. The UPDATE clears the live rows only: old row versions, WAL and point-in-time restore history keep earlier excerpts until vacuum or your retention removes them.

### Patch Changes

- 2bbf6e8: Evidence proposal staging now locks the commitment row, and the expiry sweep locks its candidates before updating, so a commitment is no longer left expired with a pending evidence proposal (issue #713).
  
  Staging takes the memory row key share before the commitment row (the order edge apply and archive use), and the sweep updates only the rows it locked.
- Updated dependencies [fbb52a9]
- Updated dependencies [f017aeb]
- Updated dependencies [2bbf6e8]
  - @3ngram/llm@0.6.0
  - @3ngram/db@0.23.0
  - @3ngram/schema@0.20.0

## 0.25.0

### Minor Changes

- 8db62af: Closer deprecation, step 2, shipped as two pull requests in one release. The Stop hook (`3ngram-hook stop`, #679) no longer sends the turn's `last_assistant_message`: the heartbeat body is the session's natural key and nothing else. The heartbeat route (#678) (`POST /api/v1/agent-sessions/heartbeat`) now ignores `lastMessageExcerpt` and never writes `agent_sessions.last_message_excerpt`, so a new session carries no excerpt. The key is still accepted, with no length bound and no minimum, because a hook installed before this release keeps sending it and a rejection would cost that turn its lease refresh. Rows written earlier keep their excerpt until the sweep or the closer clears it. The heartbeat also stops taking the shared account-lifecycle lock, since it writes no user content. Operators: deploy this only once `SESSION_CLOSER_ENABLED` is off, because with the closer on, sessions opened afterwards reach it with no excerpt. Step 3 removes the closer, the Stop nudge, the triage routes and the column. The plan is in `docs/concepts/session-continuity.mdx`, under Deprecation.
- 3bbe17f: `briefing` output V6 (MCP and REST, issue #662) adds `pendingProposals`: the proposals `review_proposals` lists as pending, counted by kind (`edge`, `fact`, `resolution`, `retention`) for the whole account in one bounded statement, each count saturating at 1,000. An overdue commitment whose `doneWhen` evidence has a pending resolution proposal carries `pendingResolution` (`reference`, `observedState`, `observedAt`), and the expiry sweep no longer expires such a commitment, so it waits in the overdue section for review. The shipped V5 output schema is unchanged.
- 477b3be: `GET /api/v1/commitments/done-when` (issue #662) lists the caller's open and waiting commitments that have a `doneWhen`, oldest `updatedAt` first, at most 25 per page, with a `nextCursor` to continue on the next read. It returns ids, statuses and the stored reference, never content, and is what the local evidence check reads.
- c876eb1: A commitment's `doneWhen` is now readable (issue #662).
  - `briefing` commitment and overdue items carry it, as stored or `null`, through the new briefing output V5.
  - `get_memories` items with a commitment row carry it beside `commitmentStatus`, through output V2.
  - The shipped V4 and V1 schemas are unchanged.
  - REST `GET /api/v1/briefing` and `GET /api/v1/memories/{id}` return it on the same terms, and the OpenAPI document moves to the composed schemas.
  - `3ngram-hook commitments show` includes `doneWhen` in the commitment detail. When the server does not send it, the field is `null` and is also listed under `missing`.
- 0df1b35: `review_proposals` lists evidence resolution proposals (issue #662) through the new output V5.
  - A resolution record is now a union on `source`. A `closer` record is the shipped record plus `source`. An `evidence` record carries the `doneWhen` reference checked, the done state observed and when it was observed, and has no run or probability.
  - Accepting an evidence proposal resolves the commitment with the evidence as its resolution reason, for example `PR B3dmar/3ngram#660 merged 2026-12-16` (`evidenceResolutionReason` in `@3ngram/schema`).
  - Rejecting one marks it rejected and leaves the commitment open.
  - The input, the tool description and the shipped V4 schema are unchanged.
  - `resolveCommitmentByMemoryId` takes an optional resolution reason.
  - The `resolution_proposals` row types its `source` and `evidenceState`.
- fa8158b: Add `POST /api/v1/resolution-proposals/evidence`, which stages a resolution proposal from a commitment's `doneWhen` evidence (issue #662). The server refuses unless the commitment is open or waiting, its `doneWhen` equals the reference, the state is the reference kind's done state (a PR merged, an issue completed, a memory resolved) and the observation is at most five minutes ahead of the server clock. A memory reference is read by the server, which ignores the claimed state: a resolved commitment or a blocker that `resolve` archived is done, and a superseded memory is refused with its successor's id. A pending proposal of either source is returned instead of staging another, and a decided (commitment, reference, state) is never staged again. The owner accepts or rejects the proposal in `review_proposals`; nothing resolves automatically.
- 5d09455: `remember` and `revise` accept a commitment's `doneWhen` (issue #662): a GitHub issue or pull request URL of one exact shape, or the memory id of a commitment or blocker in the same account. A memory id that names nothing of the caller's is rejected as invalid input with one fixed message, the same for another account's id as for a missing one, and the whole write rolls back. `revise` now also accepts `dueAt`. On a commitment successor, an omitted `dueAt` or `doneWhen` keeps the carried value, `null` clears it, and a value replaces it. Promoting a memory into a commitment sets both. A value on a non-commitment is rejected on both tools, and `null` is accepted on any type. REST takes the same fields on `POST /api/v1/memories` and `POST /api/v1/memories/{id}/revise`.

### Patch Changes

- Updated dependencies [8db62af]
- Updated dependencies [3bbe17f]
- Updated dependencies [477b3be]
- Updated dependencies [c876eb1]
- Updated dependencies [0df1b35]
- Updated dependencies [fa8158b]
- Updated dependencies [a406dc8]
- Updated dependencies [5d09455]
- Updated dependencies [6385b65]
- Updated dependencies [4821682]
- Updated dependencies [0240c51]
  - @3ngram/schema@0.19.0
  - @3ngram/db@0.22.0

## 0.24.0

### Minor Changes

- 3f794bd: The session lease-expiry sweep now runs whether or not `SESSION_CLOSER_ENABLED` is set. The Stop heartbeat stores the last assistant message on the session row either way, and before this change nothing cleared it while the closer was off (the default), so the excerpt of every session stayed stored. With the closer off the sweep closes crashed sessions, clears the excerpt of every closed session at its next run (at most 100 per tenant per run, so a backlog clears over several runs) and enqueues no closer. With the closer on nothing changes: excerpts still wait out the seven-day TTL. Operators: the resident worker now always registers the `session-sweep` scheduler, and the one-shot `node dist/once.js session-sweep` sweeps instead of exiting at once when the flag is off. `sweepSessions` in `@3ngram/core` gains an optional `closerEnabled` (default `true`), and `dbSessionSweepRepo` takes its enqueue port as optional; built without one, it refuses an enqueue.

## 0.23.0

### Minor Changes

- 3f0d9d6: The account data export (`GET /api/v1/export`) gains `accountGrants`: the other accounts the user may authorize as a login, with the label a deployment gave each. It is an empty list on self-host. `UserDataExport` in `@3ngram/db` gains the same required field (also re-exported by `@3ngram/core`; its row type `ExportAccountGrantRow` is exported from `@3ngram/db`), so an `ExportEnricher` is unaffected but code that builds a `UserDataExport` by hand must add it.
- 6a35868: Export `listAccountGrants`, `grantAccount` and `withdrawAccount` from `@3ngram/db` over the `account_grants` functions, and re-export `listAccountGrants` from `@3ngram/core/auth`. A deployment builds its `resolveActAs` hook on `listAccountGrants`; `grantAccount` and `withdrawAccount` are for operator code and must stay off request paths. `grantAccount` throws the new `AccountGrantRefusedError` (`same_user` or `unknown_or_erased`) when the database refuses the pair.

### Patch Changes

- Updated dependencies [3f0d9d6]
- Updated dependencies [6a35868]
- Updated dependencies [5e331fc]
  - @3ngram/db@0.21.0
  - @3ngram/schema@0.18.0

## 0.22.0

### Minor Changes

- f6b14f4: Follow-ups to the consent account picker (#583):
  
  - `verifyLoginProof` is no longer exported from `@3ngram/core/auth`. A transport redeems a login proof with `redeemLoginProof`, which also compares the password fingerprint; `verifyLoginProof` alone compares nothing. Nothing in the engine or the platform imported it.
  - `verifyAccessToken` refuses a token whose JOSE `typ` is the login proof's, as defence in depth: a proof's audience already differs from the resource's.

### Patch Changes

- e51570a: The OAuth provider's issuance observer may now be an async function without risk: a rejection it returns is dropped like a synchronous throw, instead of surfacing as an unhandled rejection after the token exchange returned (#569). The server's own observer is synchronous, so nothing changes for it.
- Updated dependencies [3c23e82]
- Updated dependencies [9e8a8ff]
- Updated dependencies [00325ec]
- Updated dependencies [441d238]
  - @3ngram/db@0.20.1

## 0.21.0

### Minor Changes

- 301ba16: A password change can now also disconnect every connected app (#571). `POST /auth/change-password` accepts an optional boolean `revokeOauthGrants`. When true, the same transaction that changes the password also revokes the login's live OAuth tokens and deletes its authorization codes, its own and those it authorized for other accounts, as a password reset always does. Absent or false, a password change behaves as before and connected apps stay connected. API keys are not touched either way; a reset is still the path that revokes everything.
  
  Operators: migration `0054` adds the `auth_revoke_login_grants` function, and `provision-roles.sql` grants the runtime role EXECUTE on it. Apply the role provisioning after migrating, as for earlier resolver functions; until then a change-password request that sets the flag fails and changes nothing, and requests without it are unaffected.
  
  `changePasswordAndRevokeOthers` (core) takes an optional `{ revokeOauthGrants }` and `rotatePasswordAndRevokeOthers` (db) an optional fifth argument.
- d106fee: The consent page now has an account picker (#506). A login that the act-as hook grants other accounts, and that submits correct credentials without an `account`, gets no code yet: `POST /oauth/authorize` answers `200` with a page listing its own account first and then the granted ones, nothing preselected. Choosing one posts the form again with the chosen `account` and a `login_proof` in place of the credentials, and the code is minted through the existing path, with the choice re-resolved through the hook. The proof is the five-minute signed token from `signLoginProof`; a proof that does not hold (forged, expired, signed for another request, or older than a password reset or change) gets the wrong-password answer and no code. It is not single use within its five minutes.
  
  Behaviour change for a deployment with a `resolveActAs` hook: such a login used to get a code for itself straight away, and the hook is now also asked once on every credentials POST that names no account (a throw there fails that consent). A consent POST that already names an `account`, a login the hook grants nothing, and a deployment with no hook are unchanged.
  
  `consentSubmissionSchema` in `@3ngram/schema` is now a union: credentials (as before), or `login_proof` with a required `account`. `@3ngram/core/auth` adds `redeemLoginProof`, which verifies a proof and returns the login for the mint only while the stored password hash is still the verified one and sign-in is not disabled, plus `resolvePickerTargets` and `pickerChoiceAccount`, the picker's two account rules. `@3ngram/db` adds `getSignInPasswordHashById`. No migration.
- cfcffbc: The password hash a consent verified no longer leaves core (#574, item 4). `verifyLogin` and `redeemLoginProof` now return a `LoginHandle`: a frozen object that shows the login's `userId` and nothing else. `signLoginProof` and the code grant's `login` take that handle, and core opens it only where the hash is needed (the proof's fingerprint, the code mint's locked comparison). The code grant also refuses a handle whose login is not the one approving it (the actor, or the subject of its own grant). A transport can neither build a handle nor read the hash from one, so it cannot log it or put it in a response, and an object a caller assembles (`{ userId, passwordHash }`) is refused with a `TypeError` where it used to be accepted.
  
  Breaking for code that calls these functions directly: `@3ngram/core/auth` exports the type `LoginHandle` in place of `VerifiedLogin`, and the value `verifyLogin` returns has no `passwordHash`. Pass the returned value on unchanged. `@3ngram/db` still exports `VerifiedLogin` for `insertOauthCode`; nothing changes there apart from a comment that states the READ COMMITTED dependency of the reset, the code mint and the exchange (#574, item 8), which the integration suite now asserts.
  
  No behaviour change over HTTP.
- 3a834ef: Add the consent login proof to `@3ngram/core/auth`: `signLoginProof` and `verifyLoginProof`, with `passwordFingerprint` and `LOGIN_PROOF_TTL_SECONDS`. A proof is a five-minute RS256 JWT signed with the current `OAUTH_JWKS` key that says a login passed the credential check for one authorization request (client, redirect URI, PKCE challenge, scope, state). It has its own `typ` and audience, so it is never accepted as an access token, and carries a SHA-256 fingerprint of the verified password hash so a caller can refuse it after a password change. Nothing uses it yet: the account picker on the consent page (issue #506) will.
- 1a351dc: Direct sign-in can now be disabled for one account (#529). A nullable `users.login_disabled_at` (migration 0052, a catalog-only column add). Run it before deploying this server, which selects the column; like any `ALTER TABLE` it takes a brief exclusive lock on `users`, so on a busy database run it with a `lock_timeout` and retry. Rolling the server back afterwards leaves the column harmless but unenforced: an account disabled in the meantime can sign in again until the server is redeployed. While it is set, the account's own email and password are refused: `/auth/login` and the OAuth consent credential step answer exactly as for a wrong password, and `/auth/forgot-password` exactly as for an unknown email, issuing no reset. Sessions, API keys and OAuth tokens already issued keep working, and a grant another login authorizes for the account through `resolveActAs` is unaffected. `disableLogin(userId)` and `enableLogin(userId)` in `@3ngram/db`, re-exported from `@3ngram/core/auth`, set and clear the flag; both are idempotent, refuse an erased account, and write a `login.disable` / `login.enable` audit row by id. Disabling also burns the account's outstanding password-reset tokens and removes its email-verification links; while the flag is set a signup retry or a verification resend for the address issues no link, and `insertSession` refuses with the new `LoginDisabledError`, so no path mints a session for the account's own credentials. `insertOauthCode` refuses the same way for a login disabled after its password was verified, and the consent page answers it like a wrong password. `insertPasswordResetToken` now returns whether it stored the token, and `UserRow` gains `loginDisabledAt`. Self-host behaviour is unchanged until the flag is set.
- 7488468: Add the optional `resolveActAs` hook to the server `Extension` (#506). When a deployment supplies it, the consent POST accepts an optional `account` id: after the credential check the server re-resolves the accounts the login may authorize and mints the code for that account, with the login recorded as the grant's actor. An account the hook does not return, an unknown id and a deployment with no hook all get `403 access_denied` and no code. Without `account` the flow is unchanged, and self-host behaviour does not change. `@3ngram/core/auth` exports `resolveConsentSubject`, `ActAsResolver`, `ActAsTarget` and `ConsentSubject`. A granted account that has since been deleted gets the same refusal. The issuance observer passed to `createOAuthServerProvider` can no longer fail an exchange that has already committed (#548).
- 51be478: Authorization codes are now cleaned up, and the lookups that find an account's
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
- bdb43bf: Follow-ups from the review of the password-reset fix (#574). Minting an authorization code now also reads the subject account's `users` row `FOR SHARE`, after the login's, so a password reset of the account a code is minted for is ordered against the mint, as it already was against the exchange. Account erasure and client disconnect now lock an account's authorization codes in id order before they delete or burn them, the order the reset and `revokeActorGrant` use, so two of them can no longer deadlock on shared code rows. `AuthorizeCodeGrant.login` in `@3ngram/core` is now required, so no caller can skip the current-password check by leaving it out. A caller that builds an `AuthorizeCodeGrant` without `login` no longer compiles, hence the `@3ngram/core` minor. The minors also cover the exports added with the reset fix under a patch bump: `CredentialChangedError`, `VerifiedLogin` and the `login` parameter of `insertOauthCode` in `@3ngram/db`, and `verifyLogin`, `VerifiedLogin` and `CredentialChangedError` in `@3ngram/core/auth`. Doc comments corrected; no migration.
- 8fccf65: A deployment can now end one login's grants on one account (#568). `revokeActorGrant(accountId, actorUserId)` in `@3ngram/core/auth` revokes the account's live OAuth tokens that the login authorized, on every client, and deletes the pending codes it minted there; the account's own grants and other logins' grants are untouched. Commit the withdrawal so the act-as hook stops returning the account, then call it: the hook is never asked at refresh. The consent POST now asks the hook a second time after the code is minted and deletes the code if the account is gone, so a consent in flight during a withdrawal mints nothing (`AuthorizeCodeGrant.stillGranted`, `ActAsWithdrawnError`). `GET /auth/oauth-clients` and `AuthorizedClientView` add `actorUserIds`, the other logins behind each connected client (empty for a client the account authorized itself). The consent refusal log line adds a `reason` (`account_not_granted` or `account_deleted`); the response is unchanged. No migration.

### Patch Changes

- 41922ed: Closes the act-as gate (#568); a deployment may now supply `resolveActAs`. When the hook's second answer at consent no longer returns the account, the engine deletes only the code it just minted (new `deleteOauthCode(userId, codeHash)` in `@3ngram/db`) instead of ending every grant the login holds on the account, so a hook that wrongly answers no costs one approval and no live connector. The refusal log line gets its own `reason`, `account_withdrawn`; the response is unchanged. The engine's check that the target account is live is now a stated, tested contract: a deleted or erased account the hook still returns gets `403 access_denied` and no code. The hook's contract is written out on `Extension.resolveActAs` and `ActAsResolver`: return only accounts with a verified email, answer from committed state (no cache, no lagging replica), throw on an internal error, and call `revokeActorGrant` after the withdrawal commits, not inside its transaction. The engine does not ask the hook at refresh. No migration.
- ffff674: Disabling sign-in is now ordered against email verification (#580, follow-up to #529).
  
  - `disableLogin` takes the per-user email-verification lock, after the account-lifecycle and password-reset locks. Before, disabling an account at the moment its verification link was redeemed could deadlock: one side was aborted with `40P01` and either `/auth/verify-email` answered 500 or the disable failed. Data stayed consistent either way. A verified account was never affected.
  - Migration 0053: `auth_retry_unverified_signup` no longer replaces the password or mints a link for an account whose sign-in is disabled. A retry that read the flag just before a concurrent disable could do both. No credential came out of it (no session is minted for a disabled account), but a link was issued while the flag was set. The migration replaces one function body; no table is rewritten or locked.
  - `disableLogin` removes the account's verification links on every call, also when the flag was already set, so calling it again clears a link left behind before this fix.
  - `insertEmailVerificationToken` (core: `requestEmailVerification`) now throws `LoginDisabledError` for an account whose sign-in is disabled. It used to mint a link that could mark the email verified but never produced a session. Nothing in the engine called it for such an account.
  
  No new exports.
- 631ea24: Disconnecting a client now also ends a grant that was on its way (#573). A code exchange that had consumed its code just before the disconnect could still commit a new token pair afterwards: the disconnect only marked unused codes as used, which changes nothing for a code already consumed. `revokeClientForUser` now takes the account-lifecycle lock first and deletes every code the account holds for the client, consumed or not. The exchange takes the same lock and refuses when its code row is gone, so it either committed before the disconnect (and its pair is revoked) or gets `invalid_grant`. Other accounts' codes and grants for the same client are untouched. A disconnect now waits for whatever holds the same account's lifecycle lock at that moment (an erasure, a code exchange or mint, a refresh rotation, other credential issuance, a content write), where it used to run beside them; these are short transactions. The delete filters on account and client, which `oauth_codes` has no index for yet (#572).
- 7dc93b0: A password sign-in can no longer keep a session across a reset or password change it raced (#575). The sign-in checks the password and then inserts its session in a separate transaction; a reset that committed in between had already revoked sessions, so the new one survived it. `insertSession` now takes the verified login as an optional fourth argument: with it, the insert reads the user's row `FOR SHARE` and refuses with `CredentialChangedError` unless the stored hash is still the one that was verified. The password operation either waits for the insert and revokes the new session with the rest, or has committed and nothing is minted. `login()` passes the verified login and answers the refusal like a wrong password; `issueSession` takes the handle as an optional third argument. Email verification mints its session without one, as before.
- a3ade93: A password reset now also revokes the live OAuth tokens the login authorized for other accounts and deletes the pending authorization codes it holds or minted (migration 0051, #567). Nothing approved with the old password can mint after the reset: the token exchange takes a shared lock on the account's and the actor's user rows and refuses when the code row is gone, and the consent POST mints a code only while the password it verified is still the login's current one (otherwise it answers like a wrong password). `@3ngram/core/auth` adds `verifyLogin`, `VerifiedLogin` and `CredentialChangedError`. Run the migration before deploying; it replaces `auth_reset_password` and adds no table or column.
- Updated dependencies [41922ed]
- Updated dependencies [301ba16]
- Updated dependencies [d106fee]
- Updated dependencies [cfcffbc]
- Updated dependencies [ffff674]
- Updated dependencies [631ea24]
- Updated dependencies [1a351dc]
- Updated dependencies [7dc93b0]
- Updated dependencies [eea0a6c]
- Updated dependencies [7488468]
- Updated dependencies [51be478]
- Updated dependencies [bdb43bf]
- Updated dependencies [a3ade93]
- Updated dependencies [8fccf65]
  - @3ngram/db@0.20.0
  - @3ngram/schema@0.17.0

## 0.20.0

### Minor Changes

- a202ac8: Close the issuance-side gaps that must be shut before an OAuth grant can name an acting login (issue #506, step 2a; issue #531). Nothing sets an actor yet, so token behaviour for every grant today is unchanged.

  `@3ngram/db`: `insertOauthTokenPair` takes the consumed code's hash as a fifth argument and reads the code's actor inside its own transaction, holding the actor's `users` row `FOR SHARE`. An actor that is hard-deleted or erased mid-exchange now gives `undefined` (mapped to `invalid_grant`) and writes no token rows, where a hard delete used to surface as a foreign-key error (HTTP 500). `rotateOauthRefreshToken` applies the same check to the predecessor's actor. Both now return `IssuedOauthGrant | undefined` (`{ actorUserId }`) instead of a boolean. `NewOauthToken.actorUserId` and `oauthCodeActor` (unreleased) are removed.

  `@3ngram/core`: `createOAuthServerProvider` takes an optional `onIssued` callback that receives each successful exchange's `IssuedOAuthGrant` (`{ userId, actorUserId }`).

  `@3ngram/server`: the `token.issue` audit row carries the token's account as `userId` and, for a grant made by a different login, that login as `metadata.actorUserId`.

### Patch Changes

- 0ffe48f: Bump `jose` 6.2.17 -> 6.2.18 in `@3ngram/core` (Renovate update).
- 6858b8e: Record the login that authorized an OAuth grant for a different account (issue #506). A nullable `actor_user_id` on `oauth_codes` and `oauth_tokens` (migration 0048, foreign key to `users` with cascade) is copied from the code to the token pair it is exchanged for, and from each rotated refresh token to its successor, so a whole token family names its actor and a refresh can neither drop nor change it. Nothing sets it yet: a login authorizing itself, which is every grant today, leaves it NULL, and token behaviour is unchanged.

  `@3ngram/db`: `NewOauthCode` and `NewOauthToken` gain an optional `actorUserId`, and `oauthCodeActor(userId, codeHash)` reads a consumed code's actor (tenant-scoped, with an explicit `user_id` predicate): `null` for a code with no actor, `undefined` when the code is gone, in which case the exchange fails with `invalid_grant` instead of issuing an unattributed pair. `rotateOauthRefreshToken` ignores any `actorUserId` the caller passes and carries the predecessor's. The SECURITY DEFINER resolvers are unchanged.
- 50f1268: Add caller-bound `user_id` predicates to the edge-consolidation proposal reads (list, reject and the per-status count) as a second tenant-isolation layer alongside RLS (defense in depth, issue #147), matching `proposals-apply` and the fact-proposal modules. Result sets are unchanged while RLS functions.

  Breaking for direct `@3ngram/db` consumers: `listProposals`, `rejectProposal` and `countProposalsByStatus` now take the caller's `userId` after `tx` (`listProposals(tx, userId, query)`, `rejectProposal(tx, userId, proposalId)`, `countProposalsByStatus(tx, userId)`). Pass the same id the transaction's `withTenant()` was opened with. The `@3ngram/core` functions are unchanged.
- Updated dependencies [b836f95]
- Updated dependencies [6858b8e]
- Updated dependencies [40d8a97]
- Updated dependencies [a202ac8]
- Updated dependencies [50f1268]
- Updated dependencies [d88d365]
- Updated dependencies [b641d7c]
  - @3ngram/llm@0.5.1
  - @3ngram/db@0.19.0

## 0.19.1

### Patch Changes

- 57061c8: Bump `jose` 6.2.12 -> 6.2.17 in `@3ngram/core`.
- Updated dependencies [9335af7]
- Updated dependencies [638f4dd]
  - @3ngram/db@0.18.1
  - @3ngram/schema@0.16.1

## 0.19.0

### Minor Changes

- 1baf726: Cap how often the Stop debrief nudge re-arms. Re-entry was one nudge per turn that produced new provenance, so a long session that kept writing was asked to debrief after nearly every turn, including the turn right after a debrief. `triage/begin` now declines with the new reason `cooldown` while the run's last armed attempt is younger than `SESSION_TRIAGE_REARM_COOLDOWN_MINUTES` (default 30; `0` switches it off; blank reads as unset). The declined signal stays untriaged, so the first Stop past the window arms on it and the closer still sees it. A run's first nudge is unchanged.

  `TriageDebounceThresholds` and `SessionTriageConfig` gain the required `rearmCooldownMs`, so a composition root that builds the thresholds by hand must supply it; `loadSessionTriageConfig()` already does. `triageDeclineReasonSchema` gains `cooldown`; hooks treat any decline other than `pending` as "no nudge", so an installed `3ngram-hook` needs no update.

### Patch Changes

- Updated dependencies [1baf726]
  - @3ngram/schema@0.16.0
  - @3ngram/db@0.18.0

## 0.18.0

### Minor Changes

- e38d139: Add a bounded, tenant-scoped provenance read with recorded origin, lineage, audit events, proposals and fact identities. Core batch reads can request it and memory history includes it with graceful degradation.
- e5d7d44: Accept explicit `sessionRunId: null` on native memory writes to skip session attribution without changing any session's lease, triage state, or closer eligibility. Omitted IDs retain automatic attribution; supplied IDs still require tenant ownership. This lets agents write to another authenticated account without borrowing an unrelated conversation's session.

### Patch Changes

- 1e7e396: Add caller-bound `user_id` predicates to all six memory history reads behind `GET /api/v1/memories/{id}/history` (inspected memory and its commitment, direct relationships, the lineage walk's seed, step and node join, lineage edges, audit events, and the creating session run) as a second tenant-isolation layer alongside RLS (defense in depth, issue #427). Direct relationships now bind to the caller instead of the inspected row's owner. Result sets are unchanged while RLS functions.

  Breaking for direct `@3ngram/db` consumers: `getMemoryHistory` now takes the caller's `userId` as its second argument, `getMemoryHistory(tx, userId, memoryId)`, and binds every statement to it. Pass the same id given to `withTenant()`; a call that still uses `getMemoryHistory(tx, memoryId)` fails to compile in TypeScript, and fails at runtime in JavaScript. The `@3ngram/core` `getMemoryHistory(userId, memoryId)` signature and the REST route are unchanged.
- f618fca: Record tenant-bound producer links when proposals create facts, edges, or lifecycle events. Existing rows retain unknown provenance.
- Updated dependencies [1e7e396]
- Updated dependencies [f618fca]
- Updated dependencies [e38d139]
- Updated dependencies [7c290e0]
- Updated dependencies [e5d7d44]
  - @3ngram/db@0.17.0
  - @3ngram/schema@0.15.0

## 0.17.0

### Minor Changes

- 8fbe81f: Add `userMemoryCount` to the read-only onboarding status. Count live memories while excluding the genuine system-created welcome seed using its content hash and creation provenance. User-authored welcome lookalikes count; archived and superseded versions do not. This lets onboarding ignore delayed seed creation without writing during page rendering.

  Return a typed creation outcome from explicit welcome seeding so the dashboard can distinguish a new seed from an existing, possibly archived copy. Archived copies remain archived.

### Patch Changes

- Updated dependencies [8fbe81f]
  - @3ngram/db@0.16.0

## 0.16.0

### Minor Changes

- 87d0245: Facts supersede (#369). A fact key `(subject, predicate)` is now single-valued by default, so writing a new value no longer leaves the old one current.

  - **Replacing:** a new value closes every open value of the key that started at or before it, at its own `validFrom`. That includes values written with `cardinality: "many"`.
  - **Backdating:** a backdated value is stored as history that ends where the next newer open value starts.
  - **One write, several values:** values of one key are applied in `validFrom` order, and each ends no later than the next one starts, so a series forms a chain. At the same instant, the last value wins.
  - **Concurrency:** writers of one key are serialized, so concurrent writes cannot leave two values open. Values written without `validFrom` are ordered by transaction start.
  - **Opting out:** a fact marked `cardinality: "many"`, a new optional field on `remember` facts, holds several values at once and closes nothing. A fact written with its own `validTo` is a closed interval and closes nothing.
  - **Other writers:** accepting a fact proposal writes a single-valued fact. Import replays exported windows verbatim.
  - **History:** closing a window is the only change an existing fact row ever sees, and `asOf` and `range` reads still return every value. A value already closed is never shortened, so a value later backdated into its window overlaps it in history.
  - **`@3ngram/db` API:** `insertFacts` and `insertFact` take an optional `{ supersede }` option, which defaults to true. New exported types are `FactCardinality` and `InsertFactsOptions`.

  Facts written before this release keep their windows. A key that already has several open values has all of them closed at the start of its next single-valued write.
- b16fc73: Add the forgetting pass's run (docs/concepts/forgetting-pass.mdx). Nothing schedules it yet: the worker job and its flag ship next, default off.

  - **Core:** `runForgettingPass(userId, { gateway, budget })` reads one tenant's candidates, judges them in batches through `gateway.decide()` and stages the verdicts as retention proposals. It returns counts only.
    - It stops when the tenant has not opted in to judgment, re-checking the opt-in immediately before every call.
    - It stops without a fallback when the deployment has no judgment gateway.
    - It stops at the first refused budget reservation instead of billing past the cap.
    - Each batch is staged as soon as it returns. Usage is recorded unpriced under the new operation.
    - `dbForgettingRepo` is the production wiring.
  - **llm:** registers the metered judgment operation `memory.forget.decide`, with a $0.003 per-call ceiling sized like the closer's judgment call.
  - **db:** a stale single named as the related memory of an OPEN proposal, such as the newer side of a supersede waiting for review, is skipped while that proposal is open. Before, this applied to conflicts only. Once the proposal is decided or dismissed, the memory can be judged again, because it was only evidence.
- 5ae8329: Schedule the forgetting pass on the worker (docs/concepts/forgetting-pass.mdx), default off.

  - **`FORGETTING_PASS_ENABLED`** (default `false`, loaded with `loadForgettingPassConfig`) gates a daily `forgetting-pass` job at 04:30 UTC. It is a kill switch in the same way the closer's flag is: with it off the durable scheduler is removed and a residual job is a completed no-op.
  - **The one-shot worker** gains `node dist/once.js forgetting-pass`. It exits `0` without running while the flag is off, and `1` when a tenant's pass failed.
  - **Core** adds `forgetAllTenants`. It runs the pass for every tenant: a tenant without the judgment opt-in is skipped without reads, one tenant's failure is counted without stopping the others, and a missing judgment gateway ends the loop.
  - **Operations:** the job uses the closer's gateway and budget, built once per process. It only stages proposals for review and never changes a memory.

  The flag is wired through `.env.example`, `.env.selfhost.example` and both Compose files. The job is in the operate guide's job table.
- 57551f2: Add the `retention_proposals` table, the first step of the forgetting pass (docs/concepts/forgetting-pass.mdx). Nothing writes it yet: the pass that stages verdicts ships later, default off.

  - **The table (migration 0045):** one row per judged memory and action (`keep`, `archive`, `supersede` or `conflict`), with the related memory for supersede and conflict (never the memory itself), the chosen probability, the full choice distribution and the judge model. It has RLS and FORCE RLS, tenant-composite foreign keys to `memories`, one open proposal per memory and action, and a runtime grant of SELECT, INSERT and UPDATE with no DELETE. It holds no user text, so account erasure leaves it alone.
  - **Staging:** `@3ngram/db` adds `insertRetentionProposals`, which stages a verdict only while every memory it names is live, locking those rows against a concurrent revise or archive. A keep verdict is stored `dismissed` and is never listed. A probabilities key must be an action name or item ref, so no text reaches the table.
  - **Schema:** `@3ngram/schema` adds `retentionActionSchema`, `retentionProposalStatusSchema` and `RETENTION_ACTIONS_WITH_RELATED`. The table's CHECKs are generated from them.
  - **Export:** the data export gains a `retentionProposals` array.

  Self-hosters need the usual migration step and a re-run of `provision-roles.sql` for the new grant.
- df0c449: `review_proposals` reviews the forgetting pass's retention proposals (output V4; docs/concepts/forgetting-pass.mdx). The forgetting pass is now shipped, default off.

  - **List:** a page grows a `retentionProposals` key only when there are some, and `counts`/`totals` gain a `retention` key. Each record carries the judged memory, the action (archive, supersede or conflict), the related memory, the probability, the judge model and the lifecycle. Dismissed verdicts (keeps and those below their threshold) are never listed. The list cursor's fingerprint now names the fourth kind, so a cursor issued before this release is rejected once as invalid input; start a fresh walk.
  - **Accept:** the verdict is applied as the reviewer, in one transaction with the claim. Archive goes through the revise archive disposition, supersede adds a `supersedes` edge from the newer memory and closes the older one, and conflict records the review. A verdict that can no longer be applied returns a `conflict` error and leaves the proposal open. The answers are `applied_retention` and `rejected_retention`.
  - **Unchanged:** the tool's input and description are unchanged, so the tool-selection embeddings are not regenerated.
  - **Compatibility:** the change is additive. A client that reads V3 output keeps working, because the new keys are optional or extra and every V3 rule still holds. A client that rejects unknown keys in `counts` or `totals` must accept `retention`.
  - **Export fix:** the REST data export (`GET /api/v1/export`) now includes `retentionProposals` and its count. The previous release added them to the db export and the OpenAPI contract but not to the route. A new test compares the route's top-level keys, counts and retention fields against the generated OpenAPI.
  - **Core:** core exports `RetentionProposalRecord` and `RetentionProposalNotApplicableError`.

### Patch Changes

- eb0b4ad: Add the forgetting pass's judgment step (docs/concepts/forgetting-pass.mdx, "Judgment"). Nothing runs it yet: the pass ships later, default off.

  - **Core:** turns candidates into items (pairs first, a single in a pair judged once, a stale blocker only with newer neighbours). It renders batched `decide()` requests of at most 12 items and 48k characters, with all memory text in one fenced data block and questions that name items by positional ref only. It maps choice answers back to retention verdicts at the starting thresholds (0.85 archive and supersede, 0.6 conflict).
  - **db:** `RetentionVerdictWrite` gains an optional `dismissed` flag. A verdict below its threshold is stored dismissed with its real action, so calibration keeps it and the pass does not judge an uncertain memory again every day.
  - **Shared helpers:** the closer's fencing helper is split into `fenceJson` and `jsonLiteral`, now shared by both passes. The closer's behaviour is unchanged.
- 081f4d3: Refuse fact proposals from retired sources before changing current facts, serialize retention acceptance with account erasure, and exclude both sides of open retention proposals from conflict candidates.
- Updated dependencies [e1171f5]
- Updated dependencies [87d0245]
- Updated dependencies [df582bf]
- Updated dependencies [eb0b4ad]
- Updated dependencies [b16fc73]
- Updated dependencies [12540ae]
- Updated dependencies [081f4d3]
- Updated dependencies [272b5fb]
- Updated dependencies [57551f2]
- Updated dependencies [5c72da6]
- Updated dependencies [df0c449]
  - @3ngram/db@0.15.0
  - @3ngram/schema@0.14.0
  - @3ngram/llm@0.5.0

## 0.15.0

### Minor Changes

- 0888ff0: The session closer uses typed judgments for tenants that opted in (issue #229). An opted-in tenant's pass calls `gateway.decide()` with one Noul per briefed commitment. The excerpt is fenced as untrusted data, and the criteria say that an assertion of completion is not evidence. A commitment is resolved through `resolveForClosedRun` only when its probability reaches `CLOSER_RESOLVE_PROBABILITY` (0.9). The call is metered as `session.closer.decide`. Opted-out tenants, and deployments without a judgment gateway, keep the `complete()` path unchanged. `SessionCloserRepo` gains `isJudgmentEnabled`. `SESSION_CLOSER_ENABLED` still defaults to off.
- 48dcb4a: Add a per-tenant judgment opt-in (issue #225). The new table `user_judgment_policy` (migration 0043) has RLS and FORCE RLS, and its runtime grant is SELECT/INSERT/UPDATE. Core adds `isJudgmentEnabled`, `getJudgmentPolicy` and `setJudgmentPolicy`, and REST adds `GET` and `PUT /api/v1/settings/judgment`. The default is `off`, and there is no MCP surface. Account erasure resets the opt-in to `off`, and the account export includes it as `judgmentPolicy`. Nothing reads the opt-in yet. Each change appends a content-free `audit_log` row (`settings.judgment.set`, mode only) as a consent record.

  Self-hosters need the usual migration step. It creates the table and re-runs `provision-roles.sql`, which grants `app_user` access to it.
- 6a3adf5: Add the `rate_limits` system table (migration 0042, no RLS; `provision-roles.sql` grants the runtime role SELECT, INSERT, UPDATE and DELETE on it) and `createPostgresRateLimiter`, a `rate-limiter-flexible` Postgres limiter over that table, re-exported from `@3ngram/core`. It runs no DDL at runtime, sends every query unnamed so it works behind a transaction-mode pooler, runs one expired-row sweeper per process, and has no in-memory fallback. Nothing uses it yet. Refs #315.
- 5ceaec4: Add `incrementWindowCounter`, `readWindowCounter` and `deleteWindowCounter`: a sliding-window counter on the `rate_limits` table, re-exported from `@3ngram/core`. Each increment is one atomic upsert that slides the expiry forward, matching the Redis `INCR` + `EXPIRE` semantics of the /oauth/token failure counter; an expired row restarts at 1. Nothing uses it yet. Refs #315.
- 7dec400: Add resolution proposals, the session closer's mid band (issue #229). On the typed-judgment path, a briefed commitment judged plausibly completed (0.5 ≤ p < 0.9) is staged in the new `resolution_proposals` table instead of being resolved. The table (migration 0044) has RLS and FORCE RLS, holds one open proposal per commitment, has tenant-composite foreign keys to the memory and the session run, and is included in the export. `review_proposals` lists the new kind (output V3): `resolutionProposals` appears only when it is non-empty, `counts`/`totals` gain a `resolution` key, and accept/reject return `applied_resolution`/`rejected_resolution`. Accepting claims the proposal and then resolves the commitment through the shipped FSM-checked transition, recorded as the reviewer. A refused transition reopens the proposal. Only still-open commitments are staged, at most once per run. The input and the tool description are unchanged. Self-hosters need the usual migration step.

  Compatibility notes. MCP `review_proposals` cursors issued before this release are rejected as invalid input once, because the walk now binds the third kind. Restart such a walk from page 1. A client that strict-parses the V2 output, or switches exhaustively on `action`, has to admit the new `resolution` count key and the two new action literals.

### Patch Changes

- dc5dd43: Add `Gateway.decide()` for typed judgments and a Jev (TypeSafe AI) provider (issue #225). `createJevGateway` uses raw fetch with one bounded attempt and no retries. It checks every answer against the questions asked, and its errors carry counts only. `createOpenAIGateway().decide()` throws `NotImplementedError`. `composeGateway` routes `decide` to Jev, and the fake gateway records `calls.decide` with a fail-closed low default. New env vars `JEV_API_URL`, `JEV_API_KEY` and `JEV_MODEL` take an explicit model pin and refuse `-latest`. The new metered operation is `session.closer.decide`. Nothing calls `decide()` yet, and judgment stays off unless `JEV_*` is configured.

  Breaking for custom `Gateway` implementations: `decide` is now a required method. A wrapper or test double that implements `Gateway` by hand must add one. It can reject with `NotImplementedError('decide')`, as the OpenAI gateway does.
- eee7fe3: Add a one-shot worker entrypoint, `node dist/once.js <consolidation|surfacing|gc-clients>`, for cron-style schedulers (#315). It runs one pass without Redis, closes the database pool, and exits 0 on success, 1 on failure, or 2 for an unknown job. The resident BullMQ worker (`node dist/index.js`) stays the default. `@3ngram/core` re-exports `closeDb`, and `@3ngram/config/otel` adds `flushObservability` to drain Sentry events before a deliberate exit.
- Updated dependencies [dc5dd43]
- Updated dependencies [537811a]
- Updated dependencies [48dcb4a]
- Updated dependencies [6a3adf5]
- Updated dependencies [5ceaec4]
- Updated dependencies [7dec400]
  - @3ngram/llm@0.4.0
  - @3ngram/schema@0.13.0
  - @3ngram/db@0.14.0

## 0.14.1

### Patch Changes

- Updated dependencies [48b8972]
  - @3ngram/schema@0.12.1
  - @3ngram/db@0.13.1

## 0.14.0

### Minor Changes

- 545fb26: Briefing commitment items now carry `owner`, `scope` and `project` (issue #261). `owner` is the recorded owner label, or `null` when none was recorded; it is never inferred from content. `scope` and the nullable `project` are the riding memory's filing, read in the same join as the rest of the item, so the MCP `briefing` tool and `GET /api/v1/briefing` let a reader label ownership and filing (including an unscoped `project: null` row under `includeUnscoped`) without reading each memory back. Counts, ordering and selector semantics are unchanged.
- 2fc6fbf: `POST /api/v1/agent-sessions/triage/complete` accepts an optional `defensive: true` (issue #189). It declares that the caller armed the attempt but showed no debrief for it: the outcome is `expired` whatever was written since `begin`, and `last_triaged_event_ids` stays at the begin stamp. Before this, the Stop hook's defensive finalize (a finalize-only Stop whose `begin` armed instead of declining `pending`) could have a concurrently committing async write make `since_begin` non-empty, landing the run `completed` with that write absorbed into the watermark: no longer closer-eligible and never re-armed on, though no debrief covered it. The write now stays untriaged, re-arms the next Stop and keeps the run closer-eligible, with its provenance retained. Omitting the field is the unchanged complete; the attempt-id fence, idempotency and account erasure are unaffected. `completeSessionTriage` (`@3ngram/db`) and `completeAgentSessionTriage` (`@3ngram/core`) take the same option.

  Hook (`cmd/3ngram-hook`, released separately by `3ngram-hook-v*` tag): an attempt the hook armed but did not inject on — the finalize-only Stop above, or a failed debrief fetch — is now completed with `defensive: true`; finalizing a `pending` attempt, whose debrief was shown, is not. The field is sent only when true, and a 400 from a server older than it (its strict body rejects the unknown key) falls back to the ordinary complete, so a new hook against an old server behaves exactly as before.
- eef068b: `describe_environment` now names the authenticated account (issue #321). The report carries `account: { id }`, the uuid of the 3ngram account the token authenticated as — the same value `GET /api/v1/me` returns as `id`, stable for the account's lifetime across every OAuth client and API key, and different for every account. It is read from the live account record, not derived from a scope name or memory content, and it carries no email, display label or credential metadata. Two connectors that both show a `work` scope can now be told apart (or confirmed to be the same account) with a read-only call; `docs/concepts/scopes.mdx` documents the diagnostic and why identity, filing scope/project and read policy are separate. A request whose account has been erased gets no id: erasure already revokes its tokens, and a request already in flight is answered `account_deleted`. New exports: `describeEnvironmentOutputV3Schema` and `accountIdentitySchema` (`@3ngram/schema`), `getLiveAccountId` (`@3ngram/db`), and the `account` field on core's `EnvironmentReport`. The tool description is unchanged.
- 96c5e01: The memory history read now exposes the session run that produced a memory (issue #262). `GET /api/v1/memories/:id/history` adds `sessionRunId: uuid | null` to each audit event and `createdBySessionRunId: uuid | null` to the envelope. These are allowlisted sibling fields, never the raw payload: each is projected with `payload->>'sessionRunId'` and re-parsed through `sessionProvenancePayloadSchema`, and a value that fails the parse reads as `null`. `payloadMetadata` keeps its meaning and still describes the whole stored payload. `createdBySessionRunId` is the run on the memory's own native `create` event. It is read by its own query, so a truncated events window cannot hide it, and each version in a revision chain reports its own creating run. It reads `null` for an imported memory, a create written without provenance, or an `unavailable` events section, and it is never inferred from neighbouring events. The id is returned as recorded, without a join to `agent_sessions`. Harness and model labels are not projected.
- b3d705d: New MCP resource `threengram://facets` (issue #168): an agent or host can read the tenant's live scope and project names as `{ scopes, projects }` without already knowing them and without a new tool. It is the same payload as REST `GET /api/v1/memories/facets`, the one entry `resources/list` now returns (the memory template stays unlisted, so the corpus is still not enumerable), and it caches `private` with a 60-second TTL because the inventory changes as memories are filed, moved and superseded. The `resources/list` catalog entry itself caches `public` like the other catalogs. `describe_environment` inlines the same inventory as `facets` for hosts that never surface resources to the model, capped at `MAX_INLINE_FACET_LABELS` (50) labels per array in ascending order, with `truncated: { scopes, projects }` flagging a capped list; the resource and REST facets stay complete. `scopes` lists scopes that hold live memories; a registered scope with none is reported by `configure_scope list`, not here. A read-only token may read it; the tenant comes from the verified token and read access is asserted before the read. New exports: `describeEnvironmentOutputV4Schema`, `environmentFacetsSchema` and `MAX_INLINE_FACET_LABELS` (`@3ngram/schema`), an optional per-array `limit` on `listMemoryFacets` (`@3ngram/db`), and the `facets` field (`InlineFacets`) on core's `EnvironmentReport`. No `list_projects` tool; the tool description is unchanged.
- 3222da4: Native `remember` can now record a commitment's deadline and owner (issue #165). A `commitment` write over MCP, REST (`POST /api/v1/memories`), the SDK or the CLI (`--due`, `--owner`) accepts an optional explicit `dueAt` (ISO-8601 instant, at most millisecond precision) and `owner`. Both are written onto the auto-created commitment row in the same transaction, so briefing reports the commitment overdue once the deadline passes and the surfacing sweep expires it after the grace window, exactly as for imported commitments. Either field on a non-commitment is rejected rather than dropped, and nothing is inferred from the content: an undated commitment stays undated. A `revise` keeps the deadline, owner and commitment identity with the successor. No migration; the columns already existed.
- 0d70e7c: Complete, read-only pagination for proposal review (#320). The MCP `review_proposals` list and REST `GET /api/v1/proposals` take an optional opaque `cursor` and return `hasMore`, `nextCursor` (present exactly when `hasMore`), and live `totals` matching the status filter; the MCP list also returns per-kind `counts` for the page. The MCP list walks edge and fact proposals as one merged `created_at DESC, id DESC` stream (the id breaks ties, including same-transaction batches), so neither kind is starved and `limit` now bounds a page across both kinds; REST keeps walking edge proposals only. `count` keeps its shipped meaning (edge proposals on this page, never a total). Cursors are bound to the surface, the status filter and the tenant: a garbled cursor, or one replayed under another filter, by another tenant, or on the other surface, is rejected as invalid input. Listing runs in a read-only, repeatable-read transaction; mid-walk decisions and new proposals never cause a duplicate or a skip (see docs/concepts/memory-model.mdx).
- de8ad09: `resolve` accepts an optional `reason` (issue #234) on MCP, `POST /api/v1/memories/:id/resolve` and the SDK (`client.resolve(id, status, { reason })`), so whoever settles a commitment can say what settled it — a PR number, "superseded by X" — in the same call. The reason is trimmed and must be 1–500 characters; an empty or longer one is rejected as invalid input before anything is written. It is stored on the commitment row (new nullable column `commitments.last_resolution_reason`, migration 0040, with a length CHECK generated from the schema bound) in the same transaction as the status change, never in the append-only audit event payload, which keeps carrying only `sessionRunId`. A reason explains one transition: any later status change without one clears it (including the surfacing sweep's expiry and a revise that demotes the commitment), a same-state no-op stores nothing, and a revise that keeps the commitment carries it with the row. A blocker has no commitment row, so a blocker resolve with a `reason` is rejected as invalid input (MCP error, REST 400 with a recovery detail) instead of being dropped. The reason is memory content: it is returned only by the authenticated, tenant-scoped `GET /api/v1/memories/:id/history` (new top-level `lastResolutionReason: string | null`) and by the owner's account export, never by briefing or search, never logged (its stored and core spellings join the log redaction list), and account erasure nulls it in place alongside `owner`. The tool description is unchanged.
- a550395: `revise` gains an archive disposition (issue #217): `{ kind: "archive", memoryIds }` takes 1-50 unique memories out of the active set (`status` `active → archived`) with no successor and no edge. Content, topic, tags, `valid_from`, `valid_to` and `recorded_at` are untouched, so an archived memory stays recoverable with `status: "archived"` and through `asOf`; it leaves default ranked search, briefing and the stale-candidate queue. Each id reports its own outcome — `archived`, `already_archived` (the idempotent repeat), or `rejected` with a reason code (`not_found` for unknown and other-tenant ids, `superseded`, `open_commitment` for an open or waiting commitment, `blocker`, which leaves through `resolve`) — and runs in its own transaction, so one bad id never fails the batch. Every archived row gets an `archive` memory event with the strict payload `{ disposition: "archive", sessionRunId? }`, attributed to the transport's actor and the session run; the REST archive route now writes the same payload. Over REST the revise route's URL id is the one-element batch; the SDK's `revise()` returns the outcome list for a disposition body (overloaded, so existing callers keep their types). The tool's registered output is the new `reviseToolOutputV2Schema` union; `reviseToolOutputSchema` keeps its shape. Hard rule 1 now names the audited `active → archived` transition as its second carve-out. The tool description is unchanged (no embeddings regen).
- 38b83c9: `revise` gains a reaffirm disposition (issue #218): `{ kind: "reaffirm", memoryIds }` (the same bounded 1-50 unique batch as archive) records "reviewed, still valid". It stamps the new nullable `memories.last_reviewed_at` column (migration 0041) and writes a `reaffirm` memory event with the strict payload `{ disposition: "reaffirm", sessionRunId? }` — a new `reaffirm` event kind, with the generated `memory_events` CHECK regenerated. Nothing else changes: no new row, no edge, no status change, and content, topic, `recorded_at`, valid time and `updated_at` are untouched, so a review never poses as a revision. Briefing stale candidates now key on `GREATEST(updated_at, last_reviewed_at)`, so a reaffirmed memory leaves that section for one full stale window (30 days) and returns after it; a never-reviewed memory is judged exactly as before. Each id reports `reaffirmed` or `rejected` (`not_found`, `superseded`, `archived`). Ranked search is unchanged. The data export carries `lastReviewedAt` on every memory; account erasure leaves it (it is not content). The tool description is unchanged (no embeddings regen).
- 959ce85: Search hits now carry their filing (`scope`, nullable `project`) and, for commitments only, the lifecycle `commitmentStatus` (#319). The fields ride both MCP `search` projections (`full` and `compact`) in relevance and chronological order, the public REST `POST /api/v1/search` response, and the SDK types; the CLI labels each hit with `scope/project` and `commitment:<status>`. Memory status and commitment lifecycle are separate axes, so a resolved commitment stays a valid historical hit, now labelled instead of reading as an active instruction. Ordering, candidate sets, supersession demotion and cursors are unchanged.
- 9e3bd98: A `remember` without `scope` now lands where the account's write-scope policy says (issue #235), instead of always landing in `personal`. `configure_scope` gains a `set_write_default` action with the same shape as `set_retrieval_default`: `mode: "off"` (the default, so nothing changes until an account opts in) keeps writing `personal`, `mode: "default"` fills an omitted scope with a registered scope, and `mode: "require"` rejects an unscoped `remember` as invalid input (MCP error, REST 400 with a recovery detail) before anything is written, access- or budget-checked, or embedded. An explicit `scope` always wins. The `remember` response over MCP and REST now echoes the scope the memory was actually written to. `describe_environment` reports the effective policy as `writeScopePolicy` next to `retrievalScopePolicy`. Renaming a registry scope carries the write default along; deleting it moves the policy to `require`. Aliases are not resolved, so an alias passed to `set_write_default` is rejected as not found. New table `user_write_scope_policy` (migration 0039, RLS + FORCE RLS), included in the account export and reset by account erasure. On the native remember schema `scope` no longer carries a `personal` default, so an omitted scope survives the parse; the base remember schema used by import keeps it.

### Patch Changes

- Updated dependencies [545fb26]
- Updated dependencies [2fc6fbf]
- Updated dependencies [eef068b]
- Updated dependencies [96c5e01]
- Updated dependencies [b3d705d]
- Updated dependencies [3222da4]
- Updated dependencies [0d70e7c]
- Updated dependencies [de8ad09]
- Updated dependencies [a550395]
- Updated dependencies [38b83c9]
- Updated dependencies [959ce85]
- Updated dependencies [9e3bd98]
  - @3ngram/schema@0.12.0
  - @3ngram/db@0.13.0

## 0.13.4

### Patch Changes

- Updated dependencies [555cb9f]
  - @3ngram/db@0.12.4

## 0.13.3

### Patch Changes

- dfe6d68: Bump runtime dependencies to the newest releases past the 7-day release-age cooldown: `nodemailer` 10.0.12 -> 10.0.16 and `rate-limiter-flexible` 11.2.0 -> 11.2.1 in `@3ngram/server`, `pino` 10.3.1 -> 10.4.0 in `@3ngram/config`, and `@node-rs/argon2` 2.0.2 -> 2.2.2, `ipaddr.js` 2.4.0 -> 2.5.0 and `jose` 6.2.3 -> 6.2.12 in `@3ngram/core`. `@node-rs/argon2` 2.1.0 swapped its Rust backend from RustCrypto to argon2-rust; password hashes keep the same PHC format and parameters, and a unit test now verifies a hash minted by 2.0.2. 2.2.2 also drops the `wasm32-wasi` fallback package, so a platform without a prebuilt native binding (all linux gnu/musl x64/arm64, darwin and win32 targets still have one) no longer falls back to WASM. `ipaddr.js` 2.5.0 rejects malformed IPv6 literals it used to accept (a `::` that compresses no group, a group longer than four hex digits), which only narrows what the client-metadata fetch treats as an IP literal. `jose` 6.2.5-6.2.10 tighten JWS/JWT input validation; the RS256 access tokens this package signs and verifies are unaffected.
- Updated dependencies [34f1985]
  - @3ngram/schema@0.11.2
  - @3ngram/db@0.12.3

## 0.13.2

### Patch Changes

- Updated dependencies [a67f9a6]
  - @3ngram/db@0.12.2

## 0.13.1

### Patch Changes

- 063e312: Accept CIMD clients that prefer an unsupported token endpoint auth method but list `none` as supported. ChatGPT's connector now presents `client_id=https://chatgpt.com/oauth/client.json`, whose document declares `token_endpoint_auth_method: "private_key_jwt"` with `token_endpoint_auth_methods_supported: ["none", "private_key_jwt"]`. The schema pinned the method to the literal `none`, so the whole document failed as `metadata_invalid_document` and `/oauth/authorize` answered a bare `400 invalid_client`. The supported list is now authoritative when present and must include `none`; without it the declared method must be `none` or absent. The parsed document is still always a public client, so `/token` and the `oauth_clients` row are unchanged. Live documents for ChatGPT, claude.ai and Claude Code are pinned as schema test fixtures.

  `@3ngram/core` is republished because its published manifest pins `@3ngram/schema` exactly and `ClientMetadataResolver` parses documents with this schema at runtime; without a core release, an adopter would keep resolving CIMD documents with the old schema.

- Updated dependencies [063e312]
  - @3ngram/schema@0.11.1
  - @3ngram/db@0.12.1

## 0.13.0

### Minor Changes

- f04e568: `get_memories` items carry `supersededBy`: the direct successor (`{ id, edgeType }`, edge type `supersedes` or `updates`) when the row is superseded, `null` otherwise (current, archived, or historical without a revision edge). Superseded means not archived, closed validity and a revision edge, the precedence REST history's `lifecycleState` applies; for active rows it matches `search`'s `superseded` flag, and an imported `updates` edge on a live row still reads `null`. One hop only; lineage remains on REST `GET /api/v1/memories/:id/history` (issue #223).
- 35bff20: `revise` gains a move disposition: `{ kind: "move", predecessorId, scope?, project?, tags? }` changes a memory's filing in place. No successor and no edge are written; content, topic, status, `valid_from`, `valid_to` and `recorded_at` are untouched, so a refile neither floods the target project's recent section nor breaks `asOf` reads. The change is audited by a `revise` memory event whose payload records scope, project and tag count before and after (tags themselves stay out of the INSERT-only event table because account erasure cannot reach it). AGENTS.md hard rule 1 gains this single carve-out. Superseded and archived rows can be moved too. A move that changes nothing writes nothing. The successor kind keeps its exact shape; the input schema is now a two-branch union, and the response's `memoryType`/`topic` come from the written or moved row (issue #233). The tool's one-line description still reads "never edits in place" until the tool-selection embeddings are regenerated; the field descriptions and the concept docs carry the move semantics.

### Patch Changes

- fd10617: `revise` inherits `scope`, `project` and `tags` from the predecessor when they are omitted, instead of defaulting to `personal`, no project and no tags. A revise that left out `scope` used to move a `work` memory out of its scope and drop it from its project briefing while closing the original. Explicit values still override. The MCP and REST responses now echo the filing the successor was written with (issue #222).
- Updated dependencies [f04e568]
- Updated dependencies [fd10617]
- Updated dependencies [35bff20]
  - @3ngram/schema@0.11.0
  - @3ngram/db@0.12.0

## 0.12.0

### Minor Changes

- 61bc6bc: The surfacing sweep no longer expires a commitment the moment its due date passes. A new `COMMITMENT_EXPIRY_GRACE_DAYS` setting (default 14, 0 restores the old behaviour) keeps an overdue commitment open (or waiting), and therefore visible in the briefing's overdue section, for that many days before the worker expires it (issue #221). Library callers of `surface()` and `sweepCommitments()` that omit the new optional argument keep the previous immediate-expiry semantics; `loadSurfacingConfig()`, `SurfacingPolicy`, `expiryCutoff()` and `LEGACY_SURFACING_POLICY` are new exports.
- 062c2ba: Read endpoints for agent-session rows and triage attempts (issue #203). `GET /api/v1/agent-sessions/{sessionRunId}` returns the bookkeeping row — identity, lifecycle timestamps, `activation_epoch`, triage status and `briefed_memories`, never the excerpt or the watermark ids — and `GET /api/v1/agent-sessions/{sessionRunId}/triage-attempts` returns the run's interactive nudge history. Both are read-only, tenant-scoped, and share the events endpoint's id boundary and error mapping (unknown/foreign run id → 400 `invalid_input`).

  The history is persisted by migration `0037_triage_attempt_log`: `agent_sessions.triage_attempt_log` records one `{attemptId, armedAt, finalizedAt?, outcome?}` entry per armed Stop-nudge attempt (appended by `triage/begin`'s arm, finalized by `triage/complete`), bounded at 50 entries dropping the oldest, with `triage_attempt_count` keeping the true total so a trimmed log is detectable. An entry nothing finalized stays open — an abandoned handshake is a different fact from a zero-write continuation. The closer's claims are deliberately not logged: the log measures the nudge, which is what the #166 validation bar's ignore-rate metric needs.

### Patch Changes

- Updated dependencies [61bc6bc]
- Updated dependencies [035de9a]
- Updated dependencies [062c2ba]
  - @3ngram/db@0.11.0
  - @3ngram/schema@0.10.0

## 0.11.2

### Patch Changes

- a96fb41: Accept the ephemeral loopback port a native MCP client binds at `/oauth/authorize` (RFC 8252 §7.3), which unblocks Claude Code.

  Claude Code authenticates through a Client ID Metadata Document whose `redirect_uris` carry no port — `http://localhost/callback` and `http://127.0.0.1/callback` — and then presents `redirect_uri=http://localhost:<ephemeral>/callback`, because a native client cannot know its loopback port until it binds one. `resolveRegisteredRedirectUri` required a byte-exact match, so every Claude Code authorization ended as `400 invalid_client` with `reason=redirect_uri_mismatch` in the audit line. RFC 8252 §7.3 says the authorization server MUST allow any port at request time for loopback redirect URIs; exact matching violated that.

  A presented redirect URI now also matches when a registered URI is `http` on the same loopback host and the raw path and query are identical — the port alone may differ, on either side, so a registration that named a port no longer pins it. Hosts are compared as the URL parser normalizes them (`LOCALHOST` is `localhost`), but `localhost`, `127.0.0.1` and `[::1]` are three distinct hosts and never cross-match. Everything else is unchanged and still byte-exact: `https` URIs, non-loopback `http`, any difference in path or query, a fragment, and smuggled userinfo.

  The path and query are compared as PRESENTED rather than as URL-normalized components, so `/x/../callback` never matches `/callback`. That only holds while the raw string delimits the authority the way the parser does, so a URI carrying a character the RFC 3986 grammar forbids — a backslash above all, which the WHATWG parser reads as `/` — is refused outright instead of matched, and the authority ends at the first `/` OR `?`. Without those two rules `http://localhost\@evil.com/callback` and `http://localhost:5000?evil=1` would have matched registrations that named neither path nor query.

  `http://[::1]/callback` is now registrable: `redirectUriSchema` allowed http on `localhost` and `127.0.0.1` only, so an IPv6-only native client — which can bind no other loopback literal — was rejected at registration (DCR) or at its metadata document (CIMD) before port matching could ever run. RFC 8252 §7.3 names all three literals. The pattern is applied to WHATWG `URL.hostname`, which arrives bracketed and canonicalized, so matching `[::1]` admits every spelling of the IPv6 loopback and no other address; `[::2]`, `[fe80::1]` and `[::ffff:127.0.0.1]` are still rejected, and the presented string is still stored unmodified.

  A registered `redirect_uri` must now be an RFC 3986 URI string: any character outside printable ASCII, plus the printables the grammar excludes (`"`, `<`, `>`, `\`, `^`, `` ` ``, `{`, `|`, `}`), is rejected at the schema boundary and must be percent-encoded — `http://localhost/caf%C3%A9`, not `http://localhost/café`. RFC 6749 §3.1.2 already requires an absolute RFC 3986 URI, and both DCR and CIMD compose `redirectUriSchema`, so the rule lands on every registration path at once. It exists because the port matcher reads the raw path and query while the WHATWG parser reads the same bytes differently — `http://localhost\@evil.com/callback` MEANS `/@evil.com/callback` — and a character policy split across two layers would have relaxed the port for some accepted URIs and not others. `hasForbiddenUriCharacter` is exported so the port matcher can hold BOTH sides of a comparison to the same rule: the presented `redirect_uri`, which `authorizeRequestSchema` deliberately carries as an opaque string, and a row registered before this refine existed. A legacy row carrying such a character keeps byte-exact matching — exactly what it had before this release — instead of gaining a relaxation whose key could disagree with the parser. The constraint is still defined in one place; core imports it.

  The REQUESTED URI (ephemeral port included) becomes the effective redirect URI: it is what the 302 targets, what the authorization code is bound to, and what `/oauth/token` compares its `redirect_uri` against — so the client's own value round-trips unchanged. Resolution is idempotent, which is what the consent POST relies on when it re-resolves the hidden `redirect_uri` field. The omitted-`redirect_uri` path (exactly one registered URI) is untouched.

- Updated dependencies [a96fb41]
  - @3ngram/schema@0.9.1
  - @3ngram/db@0.10.2

## 0.11.1

### Patch Changes

- 7e254c8: Refuse an agent-session open on an account that was erased while the request was in flight.

  `openSession` took only `lockSessionAttach` and never consulted the account-deletion tombstone, so an authenticated `/open` that blocked past the erasure's bulk redaction could still INSERT a new `agent_sessions` row — selector and `briefed_memories` and all — or restamp the briefing fields on reopen. Both land user content after the write that is documented as the FINAL content write for the account (`packages/db/src/account-delete.ts`).

  It now takes the account-lifecycle advisory lock in SHARED mode and re-checks the tombstone under it as its first statement, throwing `AccountDeletedError`, which REST maps to `410 account_deleted`. Shared mode is the point: a session open must serialize against erasure, never against other session opens. Unlike the heartbeat's excerpt guard, which drops the excerpt and lets the structural lease refresh through, an open is refused outright — there is nothing left worth writing once its content is dropped.

  The heartbeat's own acquisition is hoisted above `lockSessionAttach` on the resurrect path, and only when the hook carries an excerpt. Requesting the two locks in opposite orders would otherwise close a deadlock cycle as soon as an erasure queued exclusively between them.

- Updated dependencies [7e254c8]
  - @3ngram/db@0.10.1

## 0.11.0

### Minor Changes

- 6421161: fix(worker): back off a consistently-failing closer row instead of retrying it every sweep tick

  `removeOnFail: true` (PR #181) frees a closer job's id the moment its retries exhaust, so
  a row whose pass keeps throwing — a gateway outage, a persistently unparseable verdict, a
  DB blip on `finish` — was re-enqueued on EVERY later sweep tick, forever. Sorted oldest
  `closed_at` first, that row sat at the front of every bounded batch and starved every
  newer session sharing the window.

  Migration `0035` adds `agent_sessions.closer_failure_count` (int) and
  `closer_next_attempt_at` (timestamptz, nullable). `closeSessionRun` wraps its pass in a
  try/catch: a thrown exception — never a deliberate skip, which already settles the row
  permanently or stays eligible on purpose — stamps the count and a doubling backoff (base
  one sweep tick, capped at 4 hours; `closerBackoffDelayMs`, `CLOSER_BACKOFF_BASE_MS` /
  `CLOSER_BACKOFF_MAX_MS`, `@3ngram/schema`) before re-throwing, so the job still fails and
  BullMQ still retries. The stamp fires **once per enqueued job whose BullMQ retries are
  exhausted, not once per attempt** (`CloserOptions.isLastAttempt`, fed from
  `job.attemptsMade`/`job.opts.attempts` in `apps/worker/src/queues.ts`) — without that gate,
  a single enqueue that fails all 3 of `CLOSER_JOB_OPTS`' tries would stamp the row three
  times in under two minutes and blow through the cap for what may have been a sub-two-minute
  blip. The candidate scan's WHERE clause (not the partial index — `closer_next_attempt_at
<= now()` is not IMMUTABLE, so `CREATE INDEX` refuses it) gates on it, including the
  `completed`+`needs_look` leg. Both columns reset to zero/`NULL` on a durable write-back
  (the closer's own `finishSessionTriage`, or the interactive handshake's
  `completeSessionTriage`) or a genuine resurrect — all three resurrect writers now reset it
  (the write-time attach, `openSession`'s reopen, and Stop's own `refreshLease` resurrect
  branch), not just the first one shipped with.

  The GDPR export carries both new columns, and account erasure resets them alongside
  `needs_look`.

- 05aa7ae: perf(db): bound the session-closer candidate scan by backlog, not history

  `completed` is the terminal state of the closer's happy path and was never left, so
  every session a tenant had ever run stayed in `agent_sessions_closer_idx`, sorted
  first by `closed_at`, and each sweep tick paid an untriaged-event `EXISTS` probe on
  all of them to find nothing. The work grew with age rather than load.

  Migration `0034` adds `agent_sessions.needs_look` and narrows the index predicate to
  `closed_at IS NOT NULL AND triage_status <> 'overflowed' AND (triage_status <>
'completed' OR needs_look)`, so settled history leaves the index entirely. The flag
  is raised by a provenance write that attaches to an already-`completed` run, and
  recomputed by every watermark stamp against the set it just wrote — a stamp that
  leaves an event untriaged re-raises it, which is what keeps the late-commit race
  (a `memory_events` id assigned at INSERT but visible at COMMIT) covered. The
  `EXISTS` backstop is unchanged; it is now paid only on flagged rows. Existing
  `completed` rows are backfilled by the same probe during the migration.

  The GDPR export carries the new column, and account erasure resets it alongside the
  watermark it derives from.

- 69059d7: fix(core): fence the session closer against account erasure

  Account erasure redacted `agent_sessions` (excerpt, briefed topics, project/scope)
  but never touched `activation_epoch`, so an in-flight closer pass that had already
  claimed a run could still send the pre-erasure excerpt and briefed topics to the
  external LLM gateway, and could still write a `resolve` against the tombstoned
  account — the epoch fence the closer relies on for every other resurrection case
  had nothing to trip.

  `eraseAccountData` now increments `activation_epoch` on every one of the account's
  `agent_sessions` rows in the same `UPDATE` as the redaction. Two fences follow
  from that:

  - The closer re-checks the epoch after reserving its budget slot, immediately
    before dispatching to the gateway — the last point before the excerpt/topics
    leave the process. This is a **narrowing** fence, not a serialized handoff: the
    check and the dispatch are adjacent statements with no awaited work between
    them, but the check is a read, not a lock, so it does not serialize against an
    erasure commit. The claim is a fence, not an exclusive lease, so more than one
    of an account's runs can be claimed and mid-pass at once — the honest bound is
    one racing dispatch **per concurrently-executing closer pass**, bounded by
    worker concurrency (one job at a time per replica today) times replica count,
    not a single request account-wide. Each one that does dispatch is on the wire
    for up to the gateway's timeout (30s default) before it completes. Closing that
    fully would mean holding a lock across every in-flight pass's network call,
    which the design explicitly rejects (couples erasure latency to the gateway's,
    inverts the repo's no-lock-across-network-call rule).
  - Each `resolve` the closer writes is now fenced **inside the same transaction as
    the write, ordered lock-then-read**: `transitionCommitment` (exported from
    `@3ngram/db`) locks the commitment row (`FOR UPDATE`) before reading the run's
    CURRENT `activation_epoch` in its own separate, freshly-snapshotted statement,
    and raises the new `SessionEpochFencedError` when it no longer matches the
    `stampedSessionEpoch` the caller supplies. Locking first is load-bearing: an
    epoch check folded into the write's own `WHERE` (an `EXISTS(...)` against
    `agent_sessions`) looks equivalent but is not — Postgres re-checks a
    blocked-then-woken UPDATE's own target row fresh (EvalPlanQual), but a
    sub-SELECT against another table inside that WHERE still runs under the
    statement's original snapshot, so it can read a pre-erasure epoch even after
    erasure has already committed. This one **closes** the gap rather than
    narrowing it — both orderings (the closer's transaction locks the row first, or
    erasure's bulk commitments UPDATE does) serialize correctly.

  A pass fenced at the gateway boundary releases its budget reservation, unbilled,
  and settles cleanly on the next sweep: the erasure also cleared
  `briefed_memories`, so the re-enqueued row hits `nothing-briefed` and terminates
  before ever reaching the gateway. A `resolve` fenced at the write returns a new
  `'epoch-fenced'` outcome from `resolveForClosedRun`, which the closer maps to the
  same pass-abandoning `fenced` behavior as every other epoch-fence hit — never
  retried, never counted as an ordinary per-candidate skip.

  No migration: `activation_epoch` already existed as the closer's fence column.

- 67b0c02: Age-guard the Stop nudge's `pending` decline so concurrent Stop deliveries cannot double-nudge one turn's work (issue #188).

  `triage/begin` hands the in-flight `attemptId` back on a `pending` decline so a later ordinary Stop finalizes the attempt instead of injecting again. That is safe when one process handles one Stop, and unsafe when two handle the _same_ Stop — which is what a duplicate registration of the hook's `stop` and `heartbeat` aliases produces, since a harness runs every matching hook for an event concurrently. The sibling would complete the arming process's attempt while it is still fetching the debrief, so that continuation's writes commit outside the stamped watermark, a later Stop re-arms, and the documented bound of _one nudge per turn that produced new provenance_ breaks.

  `agent_sessions` now carries `triage_armed_at` (migration `0036`), stamped by the arm alongside the attempt token, and `begin` decides by AGE: an attempt younger than `SESSION_TRIAGE_MIN_ATTEMPT_AGE_SECONDS` (default 30, bounded 1–600) declines with the new reason `pending-fresh` and **withholds** the `attemptId`. Withholding is the whole mechanism — the token is the capability to finalize, and the hook keeps no threshold, clock or arm time of its own. The separation is wide: a sibling reads the row milliseconds after the arm, a genuine later Stop is a whole model turn away.

  A finalize-only Stop is EXEMPT: `triage/begin` accepts an optional `stopHookActive`, forwarded verbatim from the harness payload, and skips the age guard when it is true. Deferring a finalize is not free — the attempt stays `pending` across the user's next turn, and the Stop that eventually completes it absorbs that turn's events into the cumulative watermark, where nothing can re-arm on them and the closer no longer selects them. The exemption cannot be reached on the delivery that can inject (that one is `stop_hook_active=false` by definition), and two concurrent finalize deliveries are settled by the existing `(status = 'pending', attempt id)` fence: one stamps the outcome, the other gets a 409, and neither may inject. A harness that never sets the field — Codex has none, Gemini CLI 0.30.0 hardcodes it false — keeps the deferral. The hook omits the field when false, so the arming path stays wire-compatible with a 7a server whose begin body is strict.

  `GET /api/v1/export` now serializes `triageArmedAt` for every agent session, matching the generated OpenAPI contract.

  `TriageDebounceThresholds` gains the required `minAttemptAgeMs`, so a composition root that builds the thresholds by hand must supply it; `loadSessionTriageConfig()` already does. `BeginTriageOptions` gains an optional `armNow` clock, read at the arm point so a slow `begin` cannot stamp an attempt as already aged.

  The age is a cross-instance subtraction — the arming process's stamp against the reading process's clock — so the guard assumes NTP-synchronised app instances. A slow reading clock only defers a finalize by one Stop; a reading clock more than the floor fast relative to the arming one reopens the race. Deriving the age where it was stamped is impossible (Stop is a fresh process per delivery), and a database clock would break the injected-clock convention the module's testability rests on, so the assumption is documented rather than engineered around.

  `triage_armed_at` is nullable and a NULL age reads as "finalize", so rows armed before this migration keep the pre-guard behavior. Deferring a finalize costs at most one Stop: a `pending` row can never arm a second injection, age only grows, and `pending` is unconditionally closer-eligible if the session ends first. An older hook needs no update — `pending-fresh` carries no `attemptId`, so the finalize it declines to authorize is unreachable either way.

### Patch Changes

- Updated dependencies [6421161]
- Updated dependencies [05aa7ae]
- Updated dependencies [69059d7]
- Updated dependencies [67b0c02]
  - @3ngram/schema@0.9.0
  - @3ngram/db@0.10.0

## 0.10.0

### Minor Changes

- 809ae0e: Add the session closer (issue #166 step 6): a lease-expiry sweep plus a resolve-only closer job on the worker, both **default-off** behind `SESSION_CLOSER_ENABLED`.

  The sweep is the producer the crash path lacked — a killed terminal touches no row, so nothing else would ever triage a dead session. It stamps an implicit `closedAt` on rows quiet for the lease plus a new one-hour grace, and hands each closed, untriaged run to the closer. The grace is load-bearing: it keeps the stamped `closedAt` outside the `closedAt <= lastSeenAt + lease` window that identifies an explicit `SessionEnd` forever, so a swept row still resurrects on a later heartbeat or resume.

  The closer claims the run with a compare-and-set on `triageAttemptId` fenced at the observed `activationEpoch`, makes ONE LLM pass over the run's briefed commitments, this-run event kinds and the bounded last-message excerpt, then live-re-reads and `resolve`s the commitments the model says the work completed. It writes nothing else — no `remember`, no `revise`, no `archive`. `resolve` is reversible via `unresolve`, which is what makes a retried model pass safe: it cannot append a duplicate corpus row. The model's reply is strict-parsed and then intersected with the briefed id set, so it cannot resolve a commitment it was never shown. The epoch is re-checked on the final write-back, so a resurrection mid-pass abandons the attempt instead of landing on a session the user has resumed.

  The generation is **metered and bounded**. `session.closer` joins the operation registry as the first `generation`-class entry, and the pass reserves against the tenant's budget before the call, records one `llm_usage` row after it, and releases the reservation — the same seam every embed call site uses, so an over-cap pass is rejected rather than silently billed. Output tokens are capped per call. `Gateway.complete()` is implemented for the OpenAI-compatible gateway (it previously threw `NotImplementedError`) and now returns `{ text, usage, model }` rather than a bare string, so callers can price the call; it accepts `maxOutputTokens` and an optional JSON-object response format, and holds its timeout until the response body is consumed rather than releasing it when headers arrive.

  Closer jobs are removed from Redis immediately on both terminal states. The job id is deterministic on `(run, epoch)` and a retained job keeps its id reserved, so anything short of immediate removal leaves a run un-enqueueable: a retained-count policy only rotates when another job finishes, which on a low-volume deployment never happens. The trade is that a persistently failing row is re-enqueued once per sweep tick rather than once ever — bounded, self-healing, and budget-capped — and the `worker: job failed` log (job id, attempt counts, error name; no content) becomes the durable trace in place of the failed-set entry.

  `SESSION_CLOSER_ENABLED` is a **kill switch, not just a first-boot default**. BullMQ job schedulers are durable in Redis, so turning the flag off removes the registered sweep scheduler and additionally makes both processors no-op — a deployment that once ran with the closer on stops closing rows and stops billing generation on the next restart.

  `renderDebriefPrompt` moves from `apps/server` to `@3ngram/core` so the closer renders the same registrar as the MCP prompt and the REST route; the rendered text is unchanged. `transitionCommitment` gains `stampedSessionRunId` for provenance a caller has already resolved — the closer's rows are closed by construction, so the normal attach path would resurrect them — and an optional `expectedFrom` compare-and-set guard, which raises the new `CommitmentStateChangedError` when the row moved between a caller's live read and its write. Without it a lost race still wrote: the FSM trigger passes `resolved -> resolved` straight through, re-stamping `resolvedAt` and appending a duplicate `resolve` event under the loser's provenance.

  The compare-and-set guard applies to the interactive `resolve` surfaces too, so a user resolving a commitment the closer is resolving concurrently no longer appends a second `resolve` event. Losing that race is resolved silently where it can be — the loser re-reads and returns the ordinary idempotent success when the commitment already reached the requested status, and reports the _actual_ from-status when it did not — so the only user-visible change is a new `409 conflict` (MCP: `conflict: commitment is no longer '<status>'; retry`) in the rare case where concurrent writers keep moving the row out from under every attempt.

  Migration `0033` adds a partial index for the closer's candidate scan (`closed_at IS NOT NULL`, excluding the terminal status) — the opposite predicate to the lease index, which therefore could not serve it. No new table; the count stays 27.

  `apps/worker` gains a Dockerfile and a service in **both** `docker-compose.yml` and `compose.selfhost.yml`. Without them a self-host stack enqueued into a void.

  Enabling the closer is a later, measured decision: the validation bar is a positive commitment-recall improvement against the documented 0% baseline, judged by a dogfood audit rather than by CI.

- 54a7993: Add the server half of the Stop-nudge handshake (issue #166 step 7a): `POST /api/v1/agent-sessions/triage/begin` and `/triage/complete`. Both address the row by the natural key `(agent, sessionId)` in the body, with the tenant from the API key — Stop is a separate process that holds the harness conversation id and nothing else. The client half is the step 7b hook (`3ngram-hook stop`), which ships in this same release and calls these routes only behind `THREENGRAM_STOP_NUDGE=1` — the nudge remains default-off.

  `begin` decides on the SERVER and answers `armed`; the hook injects only when armed. The entry rule is `idle` always, `completed` and `expired` only on a re-arm signal (a provenance event for the run whose id is outside `last_triaged_event_ids`), `pending` hands back the attempt already in flight so a later Stop finishes it rather than double-injecting, and `overflowed` is terminal. `expired` deliberately behaves like `completed` for entry: a zero-write continuation must not nag on every later Stop. The debounce requires session substance — a minimum turn count (`SESSION_TRIAGE_MIN_TURNS`, default 3) **or** elapsed time since `opened_at` (`SESSION_TRIAGE_MIN_ELAPSED_MINUTES`, default 10) **or** that same untriaged-event signal. The thresholds are tunable; the condition is not optional. A decline is a 200 carrying a content-free reason; only an unknown natural key is a 404. Both routes hand the raw body to core, which parses it once — the single validation boundary `remember` already establishes; a transport only re-parses when it must echo a normalized value, and neither triage response does.

  `complete` absorbs whatever the continuation wrote: `completed` when the run produced provenance since the attempt began, `expired` when it produced none so the closer still runs, `overflowed` past the per-run event ceiling. The watermark it stamps is the FULL bounded visible set for the run, cumulative rather than the since-begin slice — storing only the slice would re-arm immediately on the events that armed the debounce. `since_begin` is a set difference against the set `begin` stamps when it arms, so it needs no second listing, no new column, and neither of the shortcuts the design rules out (`max(createdAt)`, or "ids greater than X in uuidv7 order" — a late-committing write can hold an earlier uuidv7). Both statements reuse the existing bounded `listSessionEvents` machinery and the `memory_events` expression index.

  A stale `complete` cannot clobber a newer attempt: the stamp is fenced on `triage_attempt_id` AND on the run still being `pending`, so a crashed hook retrying, a second Stop, or a closer that re-claimed the row after the lease expired mid-handshake all get a `409` instead. That last case is the coexistence boundary the fence exists for — the closer runs on closed rows and claims them by compare-and-set on the same column, while the handshake only ever runs on leased-open rows and never resurrects one, so a nudge can neither reopen a session the closer has claimed nor advance the epoch under it.

  Because `triage_attempt_id` now has two writers, the closer's claim also **retires an abandoned handshake, `pending` → `expired`**, and asserts `closed_at IS NOT NULL`. A closed row still marked `pending` is an attempt whose session ended before `triage/complete`, so `expired` — the existing word for a triage attempt that produced no completion, and unconditionally closer-eligible — is simply the truth. Without it, a resurrection (which preserves both columns) would republish the closer's token through `begin`'s `pending` reply and let the hook finalize an attempt whose session had already died, stamping `completed` — which is _not_ closer-eligible — off ordinary post-resurrection MCP traffic. The invariant it buys is that **`pending` means an interactive attempt is in flight, and nothing else**.

  A native write that attaches to a `completed` run now atomically restores `triage_status` to `idle`, folded into the same UPDATE the attach already runs — `completed` is not terminal. It costs no extra statement, no extra lock and no rescan of the stored set: the transaction is inserting a brand-new uuidv7 event id, which by construction cannot be in a watermark stamped before it existed.

### Patch Changes

- 1160f1a: Add `agent_sessions` and a `memory_events` sessionRunId index (issue #166 step 2). Import payloads reject the reserved `sessionRunId` key. Account erasure redacts session rows in place; the GDPR export includes them.
- 5af5010: Native writes accept optional `sessionRunId` and stamp `{ sessionRunId }` on audit events. Import still rejects the key. Unknown run ids fail the write; an explicitly closed row succeeds unattributed and is never resurrected; a stale lease resurrects then attaches, and a successful attach refreshes the lease. Concurrent writes carrying the same stale run id resurrect it exactly once — `activationEpoch` advances one step per resurrection, never one per writer, so a claim fenced at the new epoch stays valid. Omitted id uses the single leased-open session for the project. `POST /api/v1/memories/:id/archive` gains an optional body carrying the same field, and the SDK's `resolve()` takes an optional `{ sessionRunId }`. The SDK's `remember()` now takes/returns the facts-capable `RememberToolArgsV2`/`RememberToolOutputV2` types instead of the V1 pair. Resolving a commitment to the status it already holds stays idempotent but now validates a supplied `sessionRunId` too: such a request previously succeeded with an unowned or nonexistent id and is now rejected as invalid input, the same as every other native write. Lease refreshes are monotonic — a heartbeat or resurrect can only move `lastSeenAt` forward, so a slow writer cannot shorten a lease a later one already extended.
- 62317d9: Add the typed provenance read: `GET /api/v1/agent-sessions/{sessionRunId}/events` lists the audit events one agent-session run produced (issue #166 step 4). Items carry `id`, `memoryId`, `eventKind`, `actorKind`, `sessionRunId` and `createdAt` — this is a narrowing of the payload-redaction rule to exactly one key, read with a jsonb operator and parsed through `sessionProvenancePayloadSchema`; the memory-history DTO stays metadata-only. Pagination is a keyset on the uuidv7 event `id` with a bounded per-call `limit` and the per-run `MAX_SESSION_EVENT_IDS` ceiling, which reports `truncated: true` rather than paging past it. A run id this tenant does not own is rejected as invalid input, the same as on the native write path.

  `sessionRunId` now canonicalizes to lowercase at one shared boundary (`sessionRunIdSchema`), reused by native remember/revise, `resolve`, the archive body, the provenance payload and the new read. The accepted input set and every exported TypeScript type are unchanged — an uppercase UUID was always valid and still is — but a parsed value is now returned lowercased. This matters because the reader compares `payload->>'sessionRunId'` as text: an uppercase spelling used to clear the uuid-typed ownership check and then match nothing, returning an empty page for a run that has events.

- 1f4c763: Add the hook-facing session-lifecycle REST surface (issue #166 step 5a): `POST /api/v1/agent-sessions/open`, `/close` and `/heartbeat`, plus `GET /api/v1/prompts/debrief`. All four address the row by the natural key `(agent, sessionId)` in the body or query — Stop and SessionEnd are separate processes that hold the harness conversation id and nothing else, so close carries no `activation_epoch` and nothing has to persist a local run-id mapping. The tenant always comes from the API key.

  `open` is idempotent by that natural key, which doubles as the request token: `startup` inserts at `activation_epoch` 1 and stamps the briefed rows the hook reports after its local truncate; a duplicate `startup` delivery with the same `project`/`scope`/`selector` changes nothing, and one with different values is a `409`. `resume` reuses the row, advances the epoch, reopens a closed or lease-expired row and refreshes the lease — without restamping the briefing. `close` sets `closed_at` once (a repeat echoes the first timestamp), deliberately freezes `last_seen_at` so `closed_at <= last_seen_at + lease` keeps identifying an explicit SessionEnd, and never clears an excerpt the closer has not consumed. `heartbeat` refreshes the lease monotonically, resurrects a closed or lease-expired row, and optionally snapshots the turn's bounded `last_assistant_message`.

  `GET /api/v1/prompts/debrief` renders the same debrief text the MCP `debrief` prompt serves — one renderer, two transports — and inlines the run's `briefed_memories` as an id → topic/status mapping so the model can tell which commitment to resolve. Instructions are server-authored and every caller- or tenant-supplied value renders inside a fenced JSON block whose fence grows past the longest backtick run in the payload; the MCP `debrief` prompt changed to the same delimited-data shape, so `scope` and `project` are no longer interpolated into its imperative sentences.

  The rendered resolve instruction is conditional on that mapping: with one, the prompt narrows resolution to the listed ids; without one — which is every MCP render, since a prompt carries no tenant data — it keeps telling the agent to resolve the commitments it completed, unchanged from before.

  Also hardens the native write-attach path: the re-read under the attach advisory lock is now `SELECT ... FOR UPDATE`, so a concurrent close cannot commit between the resurrect decision and the resurrect it justified and silently reopen an explicitly closed session. The close route is the first writer of `closed_at`, which is what made that race reachable.

- Updated dependencies [1160f1a]
- Updated dependencies [5af5010]
- Updated dependencies [809ae0e]
- Updated dependencies [62317d9]
- Updated dependencies [1f4c763]
- Updated dependencies [54a7993]
  - @3ngram/schema@0.8.0
  - @3ngram/db@0.9.0
  - @3ngram/llm@0.3.0

## 0.9.3

### Patch Changes

- Updated dependencies [33d1a7f]
  - @3ngram/schema@0.7.3
  - @3ngram/db@0.8.3

## 0.9.2

### Patch Changes

- 1ebd82c: Remove the self-imposed MCP surface caps; a gated eval replaces them.

  **`MAX_TOOLS = 12` and `MAX_PROMPTS = 2` are gone.** Both were 3ngram's own discipline, entered at the `v1.0.0` launch commit and sourced to nothing upstream — the specification defines no maximum tool count and paginates `tools/list`, and the pinned SDK enforces no limit. Neither constant was ever exported past its module and neither appears in the public API report, so there is no runtime or API change for any client: the server still registers exactly 11 tools and 2 prompts, with the same names, schemas, and annotations.

  **What replaced them is a measurement of the thing they proxied for.** The `tool-selection` eval slice moved from report-only to gated: `selection_accuracy_at_1` (0.8545) and `selection_margin` (0.1097) are recorded as floors, and `max_description_overlap` (0.6737, `briefing` ~ `handoff`) as a ceiling — a metric where lower is better, so `eval/fixtures/floors.json` gained a `ceilings` block with its own comparison rather than storing an inverted floor. A twelfth tool is no longer blocked; a twelfth tool whose description reads like an existing one now fails a required check, and the failure names the offending pair. This is the sequencing `docs/concepts/mcp-surface.mdx` prescribed — re-set the cap last, and record the reasoning as description overlap and selection accuracy rather than a number inherited from launch day — except that nothing was re-set to a new number, because a fresh figure with no measurement under it would have reproduced the original mistake higher up.

  `@3ngram/core` is included for a comment-only change: `write/archive.ts` justified its REST-only surface by citing hard rule 8 without its reason, which no longer reads correctly now that the rule is an evidence test rather than a count. No behavior changed in core.

  **The docs generator no longer arbitrates the surface.** `generate-mcp-reference.ts` threw above both ceilings, which put the argument in the one place that cannot measure either metric; the generated `docs/reference/tools.mdx` and `prompts.mdx` now cite the eval instead. `AGENTS.md` hard rule 8 became an evidence test (JTBD, regenerated surface snapshot, eval scenarios) with its enforcement named, alongside every other hard rule.

- Updated dependencies [851fa53]
  - @3ngram/schema@0.7.2
  - @3ngram/db@0.8.2

## 0.9.1

### Patch Changes

- 483c658: Five correctness fixes to the facts, portability, and retrieval surfaces.

  **`fact_proposals` is now erased on account deletion.** Account deletion tombstones the `users` row rather than deleting it, so the FK's `ON DELETE CASCADE` never fires — a staged fact proposal kept its `subject`, `predicate`, `value`, and `rationale` through an Article 17 erasure. It is now redacted in place in the same transaction as `facts` and `consolidation_proposals` (redact-in-place, not DELETE: the runtime role has no DELETE grant on memory-domain tables). The erasure receipt gains a `factProposals` count on `DELETE /api/v1/account` and in the audit tombstone.

  **`fact_proposals` is now included in the portability export.** `GET /api/v1/export` carried `facts` and `consolidation_proposals` but not the staged proposals, which are user content that is not yet a `facts` row. The archive gains a `factProposals` section (and a matching `counts.factProposals`), read under the same repeatable-read snapshot as every other section.

  **Chronological search now rejects a `query` instead of silently ignoring it.** `order: 'chronological'` is an unranked enumeration and the core path takes no query argument, so a caller passing `{order: 'chronological', query}` was returned the whole live corpus as though it had been searched. A present `query` is now a validation error naming `order: 'relevance'` as the ranked alternative. Because `query` no longer bounds the scan, chronological order now REQUIRES at least one filter (previously "query or >=1 filter").

  **Fact write timestamps no longer truncate to milliseconds.** `validFrom`/`validTo` on a written fact accepted arbitrary fractional-second precision, but core converts them with `new Date()` (millisecond) on the way to microsecond-precision Postgres columns — a finer instant silently moved the boundary of a bi-temporal window. Both bounds are now capped at 3 fractional-second digits and REJECTED beyond it, matching the facts-range read bounds, with the limit advertised in the field descriptions.

  **Imported `updates` edges no longer mark live memories superseded.** The `superseded` flag and its ranking tier-penalty counted any incoming `supersedes`/`updates` edge, but the import contract forbids `closePredecessorAt` on an `updates` edge — so every imported `updates`-edge target stayed live (`valid_to IS NULL`) yet read `superseded: true` and was demoted in ranking. The predicate now requires BOTH a revision edge AND closed validity, the same definition `memory_history`'s `lifecycleState` applies, so search and history can no longer disagree about the same row. Genuine revisions are unaffected: the revise path closes `valid_to` for both edge kinds.

- Updated dependencies [483c658]
  - @3ngram/db@0.8.1
  - @3ngram/schema@0.7.1

## 0.9.0

### Minor Changes

- 4ed7e25: core: accept structured facts on remember

  A write can now carry the facts it asserts. `remember` takes an optional
  `facts` list of `{subject, predicate, value}` triples with an optional
  confidence and valid-time window, and returns their ids alongside the memory's.
  The facts are persisted in the same transaction as the memory, so a claim and
  its source can never be half-written.

  `rememberWithFactsInputSchema` is composed BESIDE the shipped
  `rememberInputSchema` rather than replacing it. That separation is what keeps
  `revise` rejecting a `facts` key: facts belong to the assertion that introduced
  them, and a revision appends a new memory, so silently carrying facts across
  would attribute them to the wrong row.

  The per-fact contract mirrors the import path minus the fields a fresh write
  already knows — no `memoryId` (the memory is being written in the same call) and
  no `recordedAt` (knowledge time is now, by definition). Validity is stricter
  than the `facts` table alone requires: a `validTo` demands a `validFrom`, so a
  window that ends but never begins is a field-level error rather than a
  constraint violation later. At most 16 facts per write; an empty list is
  equivalent to omitting the key, and both return no fact ids.

  Transports are unchanged in this release and still reject a `facts` key at
  their own boundary — core accepts it ahead of the MCP and REST surface.

- 4cd03d4: mcp: review extracted fact proposals alongside edge proposals

  `review_proposals` now covers both kinds of proposal. Listing returns extracted
  fact proposals next to consolidation ones, and accepting a fact proposal writes
  the structured fact so `get_facts` can read it — nothing an extractor produced
  becomes queryable truth without a person accepting it.

  The input is unchanged: accept and reject still take just the proposal id.
  Proposal ids are disjoint across the two tables, so the id alone identifies
  which kind it is, and core probes the edge table first and the fact table only
  when that reports not-found — a not-found reaches the caller only after both
  miss. Any other failure propagates instead of being retried against the wrong
  table.

  Existing responses are untouched. The list result only grows a `factProposals`
  key when there are some, so a tenant with only edge proposals sees the response
  it always saw; decisions on a fact proposal answer with their own
  `applied_fact` / `rejected_fact` variants rather than changing the payload under
  the shipped `applied` / `rejected` literals. Accepting a fact proposal also
  returns the id of the fact it wrote, so a reviewer does not need a second call
  to find out what landed.

  Listing bounds each kind by the same limit rather than splitting one budget, so
  a burst of extracted facts cannot push edge proposals out of the review window.

- 1d9a420: Add an exhaustive chronological list mode to `search`.

  Retrieving everything of a given shape (every decision from a project, every commitment recorded last week) previously meant issuing a ranked search and hoping the relevance ordering happened to surface it all within the result window — there was no way to ask for a complete, chronological listing.

  `search` now accepts `order: "chronological"` alongside the default `"relevance"`. Chronological mode returns a most-recent-first, unranked enumeration of live memories narrowed by the same candidate filters ranked search already supports (memoryType, scope, project, status, asOf, recordedAfter/recordedBefore). It never calls the embedding gateway — no query is required as long as at least one filter narrows the set — and pages through a small, drift-free keyset cursor instead of the ranked path's larger frozen-ordering token.

  Superseded predecessors are excluded from chronological listings by default (an exhaustive list has no ranking to demote a superseded row with, so it drops instead — the same live-only default the dashboard memory list already uses), unless an `asOf` coordinate explicitly asks for a historical view.

- 318025a: Fix `search` to demote every superseded predecessor, and label demoted hits.

  The supersession tier-penalty in `search` only fired for a `supersedes` edge — a revision recorded with the `updates` edge kind closed its predecessor's validity exactly the same way, but escaped the ranking demotion entirely, so a superseded row could still outrank its live successor. The penalty now applies whenever a row has an incoming `supersedes` or `updates` edge, matching the existing `CLOSES_PREDECESSOR` convention used elsewhere for the same two edge kinds.

  Search hits (both MCP and REST, full and compact projections) now also carry a `superseded: boolean` flag, so a caller can tell a demoted result from a current one instead of inferring it from score alone. Ranking stays supersession-_aware_, never supersession-_filtered_: a demoted row is still returned, just ranked below its successor and now labeled as such.

### Patch Changes

- Updated dependencies [eb68c04]
- Updated dependencies [d18e749]
- Updated dependencies [c6a819c]
- Updated dependencies [91f1d39]
- Updated dependencies [88ee7d4]
- Updated dependencies [4ed7e25]
- Updated dependencies [4cd03d4]
- Updated dependencies [1d9a420]
- Updated dependencies [318025a]
  - @3ngram/db@0.8.0
  - @3ngram/schema@0.7.0

## 0.8.6

### Patch Changes

- Updated dependencies [43a200c]
  - @3ngram/schema@0.6.4
  - @3ngram/db@0.7.5

## 0.8.5

### Patch Changes

- 1263111: Stop issuing refresh tokens to OAuth clients that never advertised the `refresh_token` grant (issue #86).

  The authorization-code exchange minted a refresh token unconditionally, but the token route gates the refresh grant on the client's advertised `grant_types`. A client registered for `authorization_code` alone — which is also the schema default when a CIMD document omits `grant_types` entirely — therefore received a refresh token that the very next request rejected as `invalid_client`. Nothing in the token response signalled that, so the client had no way to know the credential was inert until it tried to use it and lost its session.

  Issuance now matches what the authorization server will actually honour: the refresh token is omitted from the response and its hash is not persisted, since a hash for a token no client was ever handed can never be presented or rotated. `refresh_token` on the token response is now optional, which is what RFC 6749 §5.1 always specified.

  Rotation additionally fails closed if a client's advertised grants are narrowed between issuance and rotation, rather than revoking the predecessor and minting no successor.

  This predates the CIMD grant-type narrowing in #85 — `grant_types: ['authorization_code']` has always been accepted.

- Updated dependencies [1263111]
  - @3ngram/db@0.7.4

## 0.8.4

### Patch Changes

- Keep `engines.node` at `>=22`. The Node 24 work should only have moved what we build, test and ship on — CI and the container base — not what consumers must run. Nothing in this closure uses a Node 24 feature, and Node 22 is supported upstream until 2027-04-30, so raising the published floor would have hard-failed Node 22 consumers on a patch release. Raising it becomes a deliberate major when there is a reason.
- Updated dependencies
  - @3ngram/db@0.7.3
  - @3ngram/schema@0.6.3
  - @3ngram/llm@0.2.4

## 0.8.3

### Patch Changes

- 6e06cd6: Build, test and ship on Node 24 (Active LTS). CI, the release workflow and the server image base move to Node 24 — `node:24-bookworm-slim`, digest-pinned. `engines.node` deliberately stays `>=22`: nothing here requires a Node 24 feature, so consumers on Node 22 (supported until 2027-04-30) remain supported.
- Updated dependencies [6e06cd6]
  - @3ngram/db@0.7.2
  - @3ngram/schema@0.6.2
  - @3ngram/llm@0.2.3

## 0.8.2

### Patch Changes

- Updated dependencies [75ff6f4]
  - @3ngram/schema@0.6.1
  - @3ngram/db@0.7.1

## 0.8.1

### Patch Changes

- 4d0d05d: Fix every CIMD client resolution failing under a real ESM runtime.

  `client-metadata.ts` imported `ipaddr.js` as a namespace (`import * as ipaddr`). That package is CommonJS with `module.exports = ipaddr` and no `exports` map, so Node's ESM interop — which relies on `cjs-module-lexer` finding statically scannable assignments — synthesizes no usable named exports. Every member of the namespace was `undefined` at runtime, so the first call, `ipaddr.isValid(...)` in `resolveHostnameDefault`, threw a `TypeError`. `resolvePublicTarget` catches any resolver throw and relabels it `dns_failure`, so **every** Client ID Metadata Document resolution failed — for hostnames and IP literals alike, with no network I/O — and surfaced to the client as a bare `400 invalid_client` attributed to DNS.

  Vitest never saw this: Vite pre-bundles CJS dependencies through its own interop and synthesizes the named exports, so the module shape under test was not the shape the deployment got.

  The import is now a default import. `scripts/check-cjs-namespace-imports.mjs` guards the class: it imports every namespace-imported bare specifier through real Node ESM resolution (a throwaway sibling module, not `createRequire().resolve()`, which would select the `require` export condition and check a different file than `import` loads for a dual package) and fails when a member the source uses is absent. Detection is by member use rather than export count, because `ipaddr.js`'s namespace is not empty — the lexer emits a literal key named `module.exports`, which makes "has some named export" a false pass — and covers destructuring (`const { isValid } = ipaddr`) as well as property access, since both yield `undefined` in production.

  The script is **not yet wired into CI**: adding the `workspace-checks` step requires a token with `workflow` scope. Until that lands it runs manually via `node scripts/check-cjs-namespace-imports.mjs`.

## 0.8.0

### Minor Changes

- 7af346c: Fix CIMD client resolution failing closed on IPv4-mapped DNS answers, and record why an `/oauth/authorize` request was rejected.

  `resolvePublicTarget` compared the DNS-reported address family against `ipaddr.process()`, which UNMAPS `::ffff:a.b.c.d` to its IPv4 form. A resolver reports that answer as family 6, so the unmapped kind (`ipv4` → 4) disagreed with it and a perfectly self-consistent answer was treated as forged: every Client ID Metadata Document fetch on such a resolver failed closed with `unsafe_address` before a socket was opened, surfacing as a bare `400 { "error": "invalid_client" }`. The agreement check now uses `ipaddr.parse()`, which preserves the wire form. The security boundary is unchanged — `isPublicClientMetadataAddress()` still unmaps via `process()`, so a mapped loopback or private answer is still rejected.

  `/oauth/authorize` now emits one structured, content-free line per REJECTED request (`oauth: authorize endpoint`) carrying a hashed `client_id_prefix` and a closed-set `reason` — `not_registered`, `metadata_*` for each CIMD failure class, `metadata_not_materialized`, `unsupported_grant_type`, or `redirect_uri_mismatch`. Previously every one of those returned an identical bare 400 with nothing written anywhere, so a stale registration and a metadata document that never loaded were indistinguishable in production logs. The response is unchanged (still a uniform `invalid_client`, no enumeration oracle); the reason is diagnostic only.

  `resolveOAuthClient()` takes a new optional `options.onFailure` callback carrying the `ClientResolutionFailure` reason. Existing two-argument callers are unaffected.

## 0.7.0

### Minor Changes

- ba229fa: Briefing bounds V2 (issue #45): core `briefing()` honours the caller-tunable `sectionLimit` (clamped to the server-side ceiling of 100) and a `sections` subset — un-requested sections are skipped entirely (fewer queries) and omitted from the result; every returned section now carries `hasMore` (`count > items.length`). Brief mode fetches only its top slice since exact counts ride the `count(*) OVER()` window. The MCP `briefing` tool registers the composed V2 input/output schemas; a legacy `{selector, mode}` call returns the same sections as before plus `hasMore`.
- cfb7d50: Handoff bounds V2 (issue #45): core `handoff()` honours the caller-tunable `sectionLimit` (default 25, clamped to the server-side ceiling of 100) and stops discarding the exact window totals the briefing-read queries already compute — the envelope now carries `counts: {decisions, commitments, preferences}` plus per-section `truncated` flags (`counts.X > X.length`). The MCP `handoff` tool registers the composed V2 input/output schemas; a legacy `{selector, generatedFor?}` call returns the same lists as before plus the additive totals.
- b704728: Add the batched bounded-content read that backs the upcoming `get_memories` MCP tool: `getMemoriesInputSchema`/`getMemoriesOutputSchema` (own bounded module `get-memories.ts`; ids 1–20, `maxContentChars` 600–65,536 with default 10,000, aggregate `ids × maxContentChars` capped at 262,144, `count` enforced to equal `memories.length`) at the one validation boundary, a single-query `getMemoriesByIds` db read (`id = ANY` under one `withTenant`, RLS-safe), and core `getMemoriesByIds(userId, ids, { maxContentChars })` returning `{ memories, notFound }` — a missing or cross-tenant id is data (`notFound`), never an error. `excerptContent` now accepts an optional max-chars argument; existing call sites keep the shipped 600-char excerpt behavior.
- 11d1916: Retrieval-scope policy enforcement in core (issue #47, layer 2 of 3). Read surfaces accept an injected `retrievalPolicy` (a strict discriminated union: `off` / `default`+scope / `require`+registered scopes), resolved once per request by the transport — core stays env-free (one core, N transports). Mode `default` fills a missing scope axis (search `scope` filter; briefing/handoff selector `kind: 'all'`) and the result ECHOES `appliedScope` — never silent; `require` throws the typed `UnscopedRetrievalError` (a `MissingSelectorError` sibling) naming the registered scopes, before any metered work; `off` is byte-identical to shipped behavior, and policy-less callers keep the exact shipped return types (`search()` returns the `ScopedSearchResult` envelope only via the policy overload — the briefing() overload precedent). `searchDashboardPage` enforces on every page of a walk. New services: `resolveRetrievalPolicy` (row → enforcement union; `require` pre-reads the registry so the error can name scopes) and `setRetrievalDefault` (asserts a `default` scope is registered — typed `ScopeNotFoundError` otherwise). `describeEnvironment` now reports `retrievalScopePolicy` (off default when unset). Stated decision: `getFacts` is NOT policy-enforced — the facts surface has no scope axis (no scope column/filter), so `default` has nothing to apply and `require` would brick the tool.

  Scope renames now carry an active retrieval default to the new name atomically. Deleting the active default switches the policy to fail-closed `require`; per-user transaction locks serialize both mutations with the policy setter.

- eb2ea4e: Per-user retrieval-scope policy store (issue #47, layer 1 of 3): a new `user_retrieval_policy` table (one optional row per user; RLS + FORCE, tenant-isolation policy, Zod-derived mode and consistency CHECKs) with `getRetrievalPolicy`/`upsertRetrievalPolicy` accessors under `withTenant()`. The policy is included in account portability exports and reset to the inert `off` state during tombstone-style account erasure. The schema contract lands in a bounded `retrieval-scope` module: the `set_retrieval_default` `configure_scope` action variant composed onto the shipped action union, the `retrieval_default_set` output variant, and the additive `describe_environment` `retrievalScopePolicy` report field. Storage + contracts only; read-path enforcement remains in the stacked core layer.
- a364654: Add the `scope_project` orientation selector variant (issue #46): `{kind:'scope_project', scope, project, includeUnscoped}` selects the scope AND project intersection the shipped union could not express, with `includeUnscoped` (default false) as the opt-in NULL-project mitigation — `scope = $s AND (project = $p OR ($includeUnscoped AND project IS NULL))` in the single `memoryScopePredicate` all six briefing sections and handoff inherit. The V2 selector union (`briefingSelectorV2Schema`, packages/schema/src/briefing-bounds.ts) is composed from the shipped variant objects, so the three shipped variants stay byte-identical and the bare `project` variant is NOT widened. Core `requireSelector` validates the new variant; the published `BriefingSelector` type carries it with a required `includeUnscoped`.
- 1471fcb: Search filters V2 (issue #48, layer 1 of 2): the MCP `search` tool accepts two new candidate-narrowing filter axes — `memoryTypes` (an OR-set of memory types, 1–8 entries, mutually exclusive with the scalar `memoryType`) and `recordedAfter`/`recordedBefore` (an inclusive transaction-time range on `recorded_at` that narrows the live view WITHOUT lifting the active-only default — unlike `asOf`, it is not time travel). New composed `searchFiltersV2Schema`/`searchQueryV2Schema` in `@3ngram/schema` (the shipped V1 schemas are untouched); the db `rowEligibility` predicate gains `memory_type = ANY(...)` and `recorded_at >=/<=` branches spliced identically into every fusion leg (leg parity preserved); core threads the filters through unchanged. Fusion weights and ranking are untouched — filters narrow candidates pre-fusion only.

### Patch Changes

- cf088c1: Restrict the briefing's `staleCandidates` section to a reviewable memory-type allowlist: `memory_type IN ('decision', 'preference', 'blocker', 'fact')`. The previous predicate excluded only `commitment`, so every other live memory older than the 30-day stale window qualified — in production that matched ~74% of active memories (dominated by bulk-imported `event`/`note` rows) and made the section unusable noise. The allowlist is core policy (`STALE_CANDIDATE_TYPES`, exported beside `STALE_WINDOW_DAYS`) and fails closed: future or imported memory types are excluded by default. `packages/db`'s `staleCandidates` now accepts the allowlist as an OPTIONAL trailing parameter (after `limit`); when omitted, the legacy NOT-`commitment` filter applies, so existing five-argument callers keep both their signature and their prior behavior. The briefing output shape is unchanged.
- Updated dependencies [58e3f9d]
- Updated dependencies [b704728]
- Updated dependencies [11d1916]
- Updated dependencies [eb2ea4e]
- Updated dependencies [0790813]
- Updated dependencies [a364654]
- Updated dependencies [2ecf3ab]
- Updated dependencies [351aee0]
- Updated dependencies [8598b09]
- Updated dependencies [1471fcb]
- Updated dependencies [1663683]
- Updated dependencies [cf088c1]
  - @3ngram/schema@0.6.0
  - @3ngram/db@0.7.0

## 0.6.3

### Patch Changes

- Updated dependencies [78c062c]
  - @3ngram/db@0.6.2

## 0.6.2

### Patch Changes

- 310e515: Make the production `DATABASE_URL` role-name check honor the `RUNTIME_DB_ROLE` environment variable (defaulting to `app_user`), matching the RLS readiness guard. A deployment whose runtime connects as a differently-named `NOBYPASSRLS` role now passes env validation instead of being rejected for not using `app_user`.

## 0.6.1

### Patch Changes

- cea2989: Make the runtime RLS guard's expected role name configurable via the `RUNTIME_DB_ROLE` environment variable (defaulting to `app_user`). This lets a deployment whose runtime connects as a differently-named `NOBYPASSRLS` role pass the readiness check, instead of the role name being hardcoded.
- Updated dependencies [cea2989]
  - @3ngram/db@0.6.1

## 0.6.0

### Minor Changes

- d5080cd: Add validated, SSRF-safe OAuth Client ID Metadata Document resolution and bounded HTTP caching.
- b88a6fa: Support Client ID Metadata Documents across OAuth discovery, authorization, token exchange, and grant management while retaining dynamic registration fallback.

### Patch Changes

- 69a66b3: Add RFC 9207 issuer identification to OAuth authorization responses and metadata.
- 63ebb77: Tenant-isolation hardening (fail-closed runtime guard): add a runtime RLS guard that asks the live database whether isolation is provably in force — the connected role is the expected NOBYPASSRLS/non-superuser runtime role and FORCE ROW LEVEL SECURITY is set on the tenant-data tables (forced-table set derived from the migrations). Wire it into a new `/ready` readiness endpoint (503 when it fails, keeping a misconfigured instance out of rotation) and as a boot-time fail-fast so a broken DB config can never begin serving traffic. Replace the string-match proof with a behavioral integration test and make the migration-drift RLS/policy checks enumerate migrations dynamically so a new tenant table that enables RLS without a tenant_isolation policy fails automatically.
- 2eb1ca8: Tenant-isolation hardening for the scopes registry: every scope query and mutation (list, rename, set-aliases, delete) and the environment-stats counts now carry an explicit caller-bound `user_id` predicate in SQL, in addition to RLS. Defense in depth — behavior is unchanged when RLS is active, since `(user_id, name)` is the natural key.
- 7c0c627: Add caller-bound `user_id` predicates to the briefing, facts, and dashboard memory reads (open/overdue commitments, live-memory and stale-candidate sections, getFacts, count/list/facets, getMemoryById) as a second tenant-isolation layer alongside RLS (defense in depth). Result sets are unchanged while RLS functions.
- e5c1a2e: Add caller-bound `user_id` predicates to every search read (FTS, recency, vector, fused legs, id fetch, and the similar-pairs self-join) as a second tenant-isolation layer alongside RLS (defense in depth). Result sets are unchanged while RLS functions.
- Updated dependencies [d5080cd]
- Updated dependencies [b88a6fa]
- Updated dependencies [63ebb77]
- Updated dependencies [2eb1ca8]
- Updated dependencies [7c0c627]
- Updated dependencies [2c1fede]
- Updated dependencies [e5c1a2e]
- Updated dependencies [535db7c]
  - @3ngram/schema@0.5.0
  - @3ngram/db@0.6.0

## 0.5.1

### Patch Changes

- e18e4a2: Bound every non-health HTTP surface with a coarse per-IP rate limit and replace trailing-slash regular expressions with linear-time normalization.
- Updated dependencies [e18e4a2]
  - @3ngram/llm@0.2.2

## 0.5.0

### Minor Changes

- 3d1f0ec: Add the REST-only ARCHIVE lifecycle operation: `POST /api/v1/memories/:id/archive` flips an active memory of any type to `status='archived'` (leaving `valid_to` NULL, so the row lands in the archived bucket that `GET /api/v1/memories?status=archived` and `GET /api/v1/stats` read) and records an `archive` audit event in the same transaction. Adoption-gate Decision D: no MCP tool mirrors this surface.

### Patch Changes

- b956a15: Ship complete public package metadata, package-level license and notice files,
  and focused package READMEs. Add a working `3ngram --version` command.
- b956a15: Add billing-neutral, optional live-memory and active-MCP-client limit primitives
  with exact transactional enforcement, explicit transport errors, and an exported
  server compatibility sentinel. Omitted limits remain unlimited for self-hosting.
- Updated dependencies [3d1f0ec]
- Updated dependencies [b956a15]
- Updated dependencies [b956a15]
  - @3ngram/db@0.5.0
  - @3ngram/llm@0.2.1
  - @3ngram/schema@0.4.1

## 0.4.0

### Minor Changes

- fb2487a: Reshape into a clean, self-hostable OSS core. Remove the billing/subscription surface and replace the `CloudExtension` seam with a neutral `Extension` seam (`resolveLimits` / `AccessGate` / `onAccountDeletion` / export enricher), all with no-op self-host defaults. Keep the budget cost-cap as a self-host feature. Consolidate docs into a single Mintlify tree and make CI fork-friendly (pgvector service container instead of hosted branches).

### Patch Changes

- Updated dependencies [fb2487a]
  - @3ngram/db@0.4.0
  - @3ngram/schema@0.4.0
  - @3ngram/llm@0.2.0

## 0.3.0

Initial public release.
