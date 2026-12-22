# @3ngram/server

## 1.20.0

### Minor Changes

- 08a0921: MCP `search` can name one clearly stronger match that a type or project filter excluded, in a new optional `outsideFilter` field (id, type, topic, score, scope and project; no content). Off by default behind `SEARCH_OUTSIDE_FILTER_HINT_ENABLED`; `hits`, ranking and paging are unchanged, and the pointer never crosses the scope filter.

### Patch Changes

- 9100a04: Require an explicit tenant-owned `sessionRunId` to attach, heartbeat, or resurrect a session run on native memory writes (`attachSingleOpen` removed). Omitting `sessionRunId` now behaves like `null`: writes save unattributed without borrowing or refreshing any unrelated open run (including across sole-open foreground runs, `2 -> 1` close/expiry transitions, and `project: null`), resolution/retention proposal acceptance passes `sessionRunId: null`, and `3ngram remember` defaults `sessionRunId` to `null` with a new optional `--session-run-id <uuid>` flag.
- Updated dependencies [9100a04]
- Updated dependencies [08a0921]
  - @3ngram/schema@0.21.0
  - @3ngram/core@0.27.0
  - @3ngram/config@0.10.0

## 1.19.0

### Minor Changes

- f017aeb: Remove the session closer's database layer (session-closer deprecation step 3, issue #673). `@3ngram/db` drops `session-closer.ts` and `session-triage.ts` (`listCloserCandidates`, `CloserCandidate`, `claimSessionTriage`, `finishSessionTriage`, `recordCloserFailure`, `readCloserSession`, `expireStaleExcerpts`, `closerBackoffDelayMs`, `CLOSER_ELIGIBLE_STATUSES`, `beginSessionTriage`, `completeSessionTriage`, `evaluateTriageEntry` and their types); `sweepExpiredLeases` and `sweepFloor` stay, now in `session-sweep.ts`, and return `SweptSession`. Attaching provenance or reopening a run no longer re-arms triage or resets the closer backoff. `last_message_excerpt` leaves the Drizzle schema and every read and write; the export keeps a `lastMessageExcerpt` key that is always `null`. `@3ngram/schema` drops the triage begin/complete and attempts schemas, `closerVerdictSchema`, `sessionCloserJobDataSchema`, `sessionCloserJobId`, `CLOSER_BACKOFF_*`, `SESSION_EXCERPT_TTL_MS` and `MAX_TRIAGE_TURN_COUNT`. `sweepSessions` only closes lease-expired runs: its result loses `excerptsExpired`, and the worker's sweep log line loses that field. **Run migration `0060` before deploying this release:** it sets every stored excerpt to `NULL` and keeps FORCE row level security on `agent_sessions`. It takes a brief exclusive lock on `agent_sessions` and sets `lock_timeout = '5s'` for the migration transaction; if the lock is not granted in time the whole batch fails and rolls back, so retry it off-peak. It does not drop the column, because the previous release's code still names it while the new schema is live ahead of the deploy; the next release drops it. The UPDATE clears the live rows only: old row versions, WAL and point-in-time restore history keep earlier excerpts until vacuum or your retention removes them.
- f6ea6ea: Remove the Stop-nudge REST routes (session-closer deprecation step 3, issue #673): `POST /api/v1/agent-sessions/triage/begin`, `POST /api/v1/agent-sessions/triage/complete` and `GET /api/v1/agent-sessions/{sessionRunId}/triage-attempts` now answer 404. A `3ngram-hook` installed before this release with `THREENGRAM_STOP_NUDGE=1` treats the 404 as "no nudge" and its Stop still exits 0. `GET /api/v1/prompts/debrief`, the session open, close and heartbeat routes, and the run read stay.

### Patch Changes

- Updated dependencies [fbb52a9]
- Updated dependencies [f017aeb]
- Updated dependencies [2bbf6e8]
  - @3ngram/core@0.26.0
  - @3ngram/llm@0.6.0
  - @3ngram/config@0.9.0
  - @3ngram/schema@0.20.0

## 1.18.0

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
- a406dc8: Storage for commitment done-conditions (issue #662). Migration 0059 adds `commitments.done_when`, an optional explicit done-condition: a GitHub issue or pull request URL, or the memory id of a commitment or blocker. The value rule is `doneWhenSchema` in `@3ngram/schema`. `resolution_proposals` gains a `source` (`closer` for every existing row, or `evidence`) and the evidence columns `evidence_reference`, `evidence_state` and `evidence_observed_at`. `session_run_id` and `probability` are now required only for closer rows, which a generated CHECK enforces. A new unique index means a rejected evidence proposal is never staged again for the same commitment, reference and state. Account erasure clears `done_when` and the evidence reference. The account data export now includes `doneWhen` on commitments, and `source` plus the evidence fields on resolution proposals. No tool or route writes these columns yet, and only the export reads them.
- 5d09455: `remember` and `revise` accept a commitment's `doneWhen` (issue #662): a GitHub issue or pull request URL of one exact shape, or the memory id of a commitment or blocker in the same account. A memory id that names nothing of the caller's is rejected as invalid input with one fixed message, the same for another account's id as for a missing one, and the whole write rolls back. `revise` now also accepts `dueAt`. On a commitment successor, an omitted `dueAt` or `doneWhen` keeps the carried value, `null` clears it, and a value replaces it. Promoting a memory into a commitment sets both. A value on a non-commitment is rejected on both tools, and `null` is accepted on any type. REST takes the same fields on `POST /api/v1/memories` and `POST /api/v1/memories/{id}/revise`.

### Patch Changes

- 6385b65: `GET /api/v1/export` now returns the rows a deployment's export hook adds. They were merged into the archive and then dropped by the route, which copies known fields only. They appear under a new `extensions` key, one entry per name the hook returned, so a hook key can never replace an engine field. The key is absent when no hook is injected, and the OpenAPI schema describes it as an open object. `readUserDataExport` now returns the hook's result as `extensions` instead of merging it into the top level.
- 0240c51: An over-cap `remember`/`revise` (`content`, or a `facts[].value`) is now refused with a message that names the field, its length after trim, the cap and the overshoot, over MCP and REST (REST carries it in `detail`). The cap and the published input schemas are unchanged (#454).
- Updated dependencies [8db62af]
- Updated dependencies [3bbe17f]
- Updated dependencies [477b3be]
- Updated dependencies [c876eb1]
- Updated dependencies [0df1b35]
- Updated dependencies [fa8158b]
- Updated dependencies [a406dc8]
- Updated dependencies [5d09455]
- Updated dependencies [4821682]
- Updated dependencies [0240c51]
  - @3ngram/schema@0.19.0
  - @3ngram/core@0.25.0
  - @3ngram/config@0.8.4

## 1.17.0

### Patch Changes

- Updated dependencies [3f794bd]
  - @3ngram/core@0.24.0

## 1.16.1

### Patch Changes

- d1065db: Upgrade `login` and `passwd` in the server and worker images to the Debian 12 security fix for CVE-2026-150246, pinned until the `node:26.13.1-bookworm-slim` base ships it.

## 1.16.0

### Minor Changes

- 3f0d9d6: The account data export (`GET /api/v1/export`) gains `accountGrants`: the other accounts the user may authorize as a login, with the label a deployment gave each. It is an empty list on self-host. `UserDataExport` in `@3ngram/db` gains the same required field (also re-exported by `@3ngram/core`; its row type `ExportAccountGrantRow` is exported from `@3ngram/db`), so an `ExportEnricher` is unaffected but code that builds a `UserDataExport` by hand must add it.

### Patch Changes

- Updated dependencies [3f0d9d6]
- Updated dependencies [6a35868]
- Updated dependencies [5e331fc]
  - @3ngram/core@0.23.0
  - @3ngram/schema@0.18.0

## 1.15.1

### Patch Changes

- d4d5ef8: Apply pinned Debian 12 security upgrades for glibc (`libc6`, `libc-bin`, CVE-2026-136270) and util-linux (`bsdutils`, `libblkid1`, `libmount1`, `libsmartcols1`, `libuuid1`, `mount`, `util-linux`, `util-linux-extra`, CVE-2026-53613) in the server and worker runner images. The `node:26.13.1-bookworm-slim` base image has not been rebuilt with them yet.
- Updated dependencies [e51570a]
- Updated dependencies [f6b14f4]
- Updated dependencies [ea95fa2]
  - @3ngram/core@0.22.0
  - @3ngram/config@0.8.3

## 1.15.0

### Minor Changes

- 301ba16: A password change can now also disconnect every connected app (#571). `POST /auth/change-password` accepts an optional boolean `revokeOauthGrants`. When true, the same transaction that changes the password also revokes the login's live OAuth tokens and deletes its authorization codes, its own and those it authorized for other accounts, as a password reset always does. Absent or false, a password change behaves as before and connected apps stay connected. API keys are not touched either way; a reset is still the path that revokes everything.
  
  Operators: migration `0054` adds the `auth_revoke_login_grants` function, and `provision-roles.sql` grants the runtime role EXECUTE on it. Apply the role provisioning after migrating, as for earlier resolver functions; until then a change-password request that sets the flag fails and changes nothing, and requests without it are unaffected.
  
  `changePasswordAndRevokeOthers` (core) takes an optional `{ revokeOauthGrants }` and `rotatePasswordAndRevokeOthers` (db) an optional fifth argument.
- d106fee: The consent page now has an account picker (#506). A login that the act-as hook grants other accounts, and that submits correct credentials without an `account`, gets no code yet: `POST /oauth/authorize` answers `200` with a page listing its own account first and then the granted ones, nothing preselected. Choosing one posts the form again with the chosen `account` and a `login_proof` in place of the credentials, and the code is minted through the existing path, with the choice re-resolved through the hook. The proof is the five-minute signed token from `signLoginProof`; a proof that does not hold (forged, expired, signed for another request, or older than a password reset or change) gets the wrong-password answer and no code. It is not single use within its five minutes.
  
  Behaviour change for a deployment with a `resolveActAs` hook: such a login used to get a code for itself straight away, and the hook is now also asked once on every credentials POST that names no account (a throw there fails that consent). A consent POST that already names an `account`, a login the hook grants nothing, and a deployment with no hook are unchanged.
  
  `consentSubmissionSchema` in `@3ngram/schema` is now a union: credentials (as before), or `login_proof` with a required `account`. `@3ngram/core/auth` adds `redeemLoginProof`, which verifies a proof and returns the login for the mint only while the stored password hash is still the verified one and sign-in is not disabled, plus `resolvePickerTargets` and `pickerChoiceAccount`, the picker's two account rules. `@3ngram/db` adds `getSignInPasswordHashById`. No migration.
- 1a351dc: Direct sign-in can now be disabled for one account (#529). A nullable `users.login_disabled_at` (migration 0052, a catalog-only column add). Run it before deploying this server, which selects the column; like any `ALTER TABLE` it takes a brief exclusive lock on `users`, so on a busy database run it with a `lock_timeout` and retry. Rolling the server back afterwards leaves the column harmless but unenforced: an account disabled in the meantime can sign in again until the server is redeployed. While it is set, the account's own email and password are refused: `/auth/login` and the OAuth consent credential step answer exactly as for a wrong password, and `/auth/forgot-password` exactly as for an unknown email, issuing no reset. Sessions, API keys and OAuth tokens already issued keep working, and a grant another login authorizes for the account through `resolveActAs` is unaffected. `disableLogin(userId)` and `enableLogin(userId)` in `@3ngram/db`, re-exported from `@3ngram/core/auth`, set and clear the flag; both are idempotent, refuse an erased account, and write a `login.disable` / `login.enable` audit row by id. Disabling also burns the account's outstanding password-reset tokens and removes its email-verification links; while the flag is set a signup retry or a verification resend for the address issues no link, and `insertSession` refuses with the new `LoginDisabledError`, so no path mints a session for the account's own credentials. `insertOauthCode` refuses the same way for a login disabled after its password was verified, and the consent page answers it like a wrong password. `insertPasswordResetToken` now returns whether it stored the token, and `UserRow` gains `loginDisabledAt`. Self-host behaviour is unchanged until the flag is set.
- 7488468: Add the optional `resolveActAs` hook to the server `Extension` (#506). When a deployment supplies it, the consent POST accepts an optional `account` id: after the credential check the server re-resolves the accounts the login may authorize and mints the code for that account, with the login recorded as the grant's actor. An account the hook does not return, an unknown id and a deployment with no hook all get `403 access_denied` and no code. Without `account` the flow is unchanged, and self-host behaviour does not change. `@3ngram/core/auth` exports `resolveConsentSubject`, `ActAsResolver`, `ActAsTarget` and `ConsentSubject`. A granted account that has since been deleted gets the same refusal. The issuance observer passed to `createOAuthServerProvider` can no longer fail an exchange that has already committed (#548).
- 8fccf65: A deployment can now end one login's grants on one account (#568). `revokeActorGrant(accountId, actorUserId)` in `@3ngram/core/auth` revokes the account's live OAuth tokens that the login authorized, on every client, and deletes the pending codes it minted there; the account's own grants and other logins' grants are untouched. Commit the withdrawal so the act-as hook stops returning the account, then call it: the hook is never asked at refresh. The consent POST now asks the hook a second time after the code is minted and deletes the code if the account is gone, so a consent in flight during a withdrawal mints nothing (`AuthorizeCodeGrant.stillGranted`, `ActAsWithdrawnError`). `GET /auth/oauth-clients` and `AuthorizedClientView` add `actorUserIds`, the other logins behind each connected client (empty for a client the account authorized itself). The consent refusal log line adds a `reason` (`account_not_granted` or `account_deleted`); the response is unchanged. No migration.

### Patch Changes

- 41922ed: Closes the act-as gate (#568); a deployment may now supply `resolveActAs`. When the hook's second answer at consent no longer returns the account, the engine deletes only the code it just minted (new `deleteOauthCode(userId, codeHash)` in `@3ngram/db`) instead of ending every grant the login holds on the account, so a hook that wrongly answers no costs one approval and no live connector. The refusal log line gets its own `reason`, `account_withdrawn`; the response is unchanged. The engine's check that the target account is live is now a stated, tested contract: a deleted or erased account the hook still returns gets `403 access_denied` and no code. The hook's contract is written out on `Extension.resolveActAs` and `ActAsResolver`: return only accounts with a verified email, answer from committed state (no cache, no lagging replica), throw on an internal error, and call `revokeActorGrant` after the withdrawal commits, not inside its transaction. The engine does not ask the hook at refresh. No migration.
- cfcffbc: The password hash a consent verified no longer leaves core (#574, item 4). `verifyLogin` and `redeemLoginProof` now return a `LoginHandle`: a frozen object that shows the login's `userId` and nothing else. `signLoginProof` and the code grant's `login` take that handle, and core opens it only where the hash is needed (the proof's fingerprint, the code mint's locked comparison). The code grant also refuses a handle whose login is not the one approving it (the actor, or the subject of its own grant). A transport can neither build a handle nor read the hash from one, so it cannot log it or put it in a response, and an object a caller assembles (`{ userId, passwordHash }`) is refused with a `TypeError` where it used to be accepted.
  
  Breaking for code that calls these functions directly: `@3ngram/core/auth` exports the type `LoginHandle` in place of `VerifiedLogin`, and the value `verifyLogin` returns has no `passwordHash`. Pass the returned value on unchanged. `@3ngram/db` still exports `VerifiedLogin` for `insertOauthCode`; nothing changes there apart from a comment that states the READ COMMITTED dependency of the reset, the code mint and the exchange (#574, item 8), which the integration suite now asserts.
  
  No behaviour change over HTTP.
- eea0a6c: A refile (`revise` with `kind: "move"`) no longer sets `updated_at` (#593). The
  tool already said it leaves dates untouched, but the bump made every refiled
  memory count as fresh: it left the stale section of the briefing and the
  forgetting pass's candidates for 30 days. The `revise` audit event still
  records when a memory was moved.
  
  Two visible effects. A memory's `updatedAt` in exports and briefings now
  reports its last lifecycle change or embedding write-back, not its last refile.
  And a refile no longer reopens a dismissed or rejected forgetting verdict; a
  reaffirm still does.
- bdb43bf: Follow-ups from the review of the password-reset fix (#574). Minting an authorization code now also reads the subject account's `users` row `FOR SHARE`, after the login's, so a password reset of the account a code is minted for is ordered against the mint, as it already was against the exchange. Account erasure and client disconnect now lock an account's authorization codes in id order before they delete or burn them, the order the reset and `revokeActorGrant` use, so two of them can no longer deadlock on shared code rows. `AuthorizeCodeGrant.login` in `@3ngram/core` is now required, so no caller can skip the current-password check by leaving it out. A caller that builds an `AuthorizeCodeGrant` without `login` no longer compiles, hence the `@3ngram/core` minor. The minors also cover the exports added with the reset fix under a patch bump: `CredentialChangedError`, `VerifiedLogin` and the `login` parameter of `insertOauthCode` in `@3ngram/db`, and `verifyLogin`, `VerifiedLogin` and `CredentialChangedError` in `@3ngram/core/auth`. Doc comments corrected; no migration.
- a3ade93: A password reset now also revokes the live OAuth tokens the login authorized for other accounts and deletes the pending authorization codes it holds or minted (migration 0051, #567). Nothing approved with the old password can mint after the reset: the token exchange takes a shared lock on the account's and the actor's user rows and refuses when the code row is gone, and the consent POST mints a code only while the password it verified is still the login's current one (otherwise it answers like a wrong password). `@3ngram/core/auth` adds `verifyLogin`, `VerifiedLogin` and `CredentialChangedError`. Run the migration before deploying; it replaces `auth_reset_password` and adds no table or column.
- Updated dependencies [41922ed]
- Updated dependencies [301ba16]
- Updated dependencies [d106fee]
- Updated dependencies [cfcffbc]
- Updated dependencies [3a834ef]
- Updated dependencies [ffff674]
- Updated dependencies [631ea24]
- Updated dependencies [1a351dc]
- Updated dependencies [7dc93b0]
- Updated dependencies [7488468]
- Updated dependencies [51be478]
- Updated dependencies [bdb43bf]
- Updated dependencies [a3ade93]
- Updated dependencies [8fccf65]
  - @3ngram/core@0.21.0
  - @3ngram/schema@0.17.0

## 1.14.3

### Patch Changes

- 6c4da5d: Refresh the `node:26.13.1-bookworm-slim` base image digest and apply pinned Debian 12 security upgrades (`libpam-modules`, `libpam-modules-bin`, `libpam-runtime`, `libpam0g`, `libzstd1`, `zlib1g`) in the server and worker runner images.
- 3ff7385: Bump `hono` to 4.13.21 (Renovate update).
- a202ac8: Close the issuance-side gaps that must be shut before an OAuth grant can name an acting login (issue #506, step 2a; issue #531). Nothing sets an actor yet, so token behaviour for every grant today is unchanged.

  `@3ngram/db`: `insertOauthTokenPair` takes the consumed code's hash as a fifth argument and reads the code's actor inside its own transaction, holding the actor's `users` row `FOR SHARE`. An actor that is hard-deleted or erased mid-exchange now gives `undefined` (mapped to `invalid_grant`) and writes no token rows, where a hard delete used to surface as a foreign-key error (HTTP 500). `rotateOauthRefreshToken` applies the same check to the predecessor's actor. Both now return `IssuedOauthGrant | undefined` (`{ actorUserId }`) instead of a boolean. `NewOauthToken.actorUserId` and `oauthCodeActor` (unreleased) are removed.

  `@3ngram/core`: `createOAuthServerProvider` takes an optional `onIssued` callback that receives each successful exchange's `IssuedOAuthGrant` (`{ userId, actorUserId }`).

  `@3ngram/server`: the `token.issue` audit row carries the token's account as `userId` and, for a grant made by a different login, that login as `metadata.actorUserId`.
- d88d365: Lock `oauth_tokens` in `id` order inside `auth_reset_password` (migration 0050, #551) so password resets serialize in the same token lock order as erasure and disconnect, and omit `ip` on account-linked `token.issue` audit rows (#549).
- Updated dependencies [b836f95]
- Updated dependencies [0ffe48f]
- Updated dependencies [6858b8e]
- Updated dependencies [a202ac8]
- Updated dependencies [50f1268]
  - @3ngram/llm@0.5.1
  - @3ngram/core@0.20.0

## 1.14.2

### Patch Changes

- 5427856: Bump the exact `hono` pin 4.13.18 -> 4.13.19 in `@3ngram/server` (Renovate update). The workspace override `hono@<4.13.18: ^4.13.18` is unchanged.
- 4e8f022: Raise the `@hono/node-server` override to `^1.19.19` so the server and worker images resolve the fix for GHSA-rmxm-3fg6-px4f, where `serveStatic` decoded the request path a second time (#407). 3ngram never calls `serveStatic`; the bump closes the advisory on the 1.x line without the MCP SDK 2.4 upgrade. Consumers that install `@3ngram/server` from npm need the same override in their own workspace, because pnpm overrides do not travel with published packages.
- e20ed60: Upgrade the MCP TypeScript SDK: `@modelcontextprotocol/server` and `@modelcontextprotocol/client` 2.3.1 -> 2.4.0, and `@modelcontextprotocol/node` 2.1.1 -> 2.1.2 (the adapter 2.1.2 requires server ^2.4.0). The advertised MCP surface is unchanged: no tool uses `x-mcp-header` on a `number` parameter or a `.meta({ id })` output schema, which are the 2.4.0 upgrade notes. The adapter now also accepts `@hono/node-server` 2.x; the lockfile stays on 1.19.19.
- 638f4dd: Bump the exact `zod` pin 4.6.6 -> 4.6.7 in `@3ngram/server`, `@3ngram/config`, `@3ngram/schema` and `@3ngram/sdk`. Upstream, 4.6.7 is a version-only release (one commit; no source change beyond the version constant), so schemas and the advertised MCP surface are unchanged.
- Updated dependencies [57061c8]
- Updated dependencies [638f4dd]
  - @3ngram/core@0.19.1
  - @3ngram/config@0.8.2
  - @3ngram/schema@0.16.1

## 1.14.1

### Patch Changes

- 6576d28: Bump `hono` 4.13.13 -> 4.13.16 in `@3ngram/server` and re-cut the `hono` override to `<4.13.16` (GHSA-4m76-xfj5-7975, GHSA-h7mg-cq63-vhpq, GHSA-3gg2-335m-rxc6, GHSA-46wx-v44x-9hh2, GHSA-4h7h-rv7c-7m2v).
- fedbdc0: Bump `hono` 4.13.16 -> 4.13.18 in `@3ngram/server` and re-cut the `hono` override to `<4.13.18` (GHSA-92p4-j3wq-jmqx, GHSA-39q9-qp46-w8xg, GHSA-h25j-2p75-qj33, GHSA-74fm-fwc7-3fwp). 3ngram calls none of the affected `hono` APIs.
- 79ada0c: Build and run the server and worker images on Node 26 Active LTS (`node:26.13.1-bookworm-slim`, digest-pinned), up from Node 24. Node 26 no longer ships corepack, so the images install the pinned pnpm with npm. `engines.node` is unchanged: the published packages still support Node 22, 24 and 26.
- f992a6e: Pin the server and worker base image to `node:24.22.3-bookworm-slim` by digest (Renovate digest pin), replacing the floating `node:24-bookworm-slim` tag.
- Updated dependencies [d745345]
  - @3ngram/config@0.8.1

## 1.14.0

### Minor Changes

- 1baf726: Cap how often the Stop debrief nudge re-arms. Re-entry was one nudge per turn that produced new provenance, so a long session that kept writing was asked to debrief after nearly every turn, including the turn right after a debrief. `triage/begin` now declines with the new reason `cooldown` while the run's last armed attempt is younger than `SESSION_TRIAGE_REARM_COOLDOWN_MINUTES` (default 30; `0` switches it off; blank reads as unset). The declined signal stays untriaged, so the first Stop past the window arms on it and the closer still sees it. A run's first nudge is unchanged.

  `TriageDebounceThresholds` and `SessionTriageConfig` gain the required `rearmCooldownMs`, so a composition root that builds the thresholds by hand must supply it; `loadSessionTriageConfig()` already does. `triageDeclineReasonSchema` gains `cooldown`; hooks treat any decline other than `pending` as "no nudge", so an installed `3ngram-hook` needs no update.

### Patch Changes

- Updated dependencies [1baf726]
  - @3ngram/schema@0.16.0
  - @3ngram/config@0.8.0
  - @3ngram/core@0.19.0

## 1.13.0

### Minor Changes

- 7c290e0: Expose include: ["provenance"] on get_memories for at most five ids, and the same bounded trace on REST memory history. Reported agent labels remain explicitly unverified.
- e5d7d44: Accept explicit `sessionRunId: null` on native memory writes to skip session attribution without changing any session's lease, triage state, or closer eligibility. Omitted IDs retain automatic attribution; supplied IDs still require tenant ownership. This lets agents write to another authenticated account without borrowing an unrelated conversation's session.

### Patch Changes

- bdb3c35: Clear the release image scan that blocked the 2026-11-05 promotion: apt and libapt-pkg6.0 2.6.1 in the pinned base carry CVE-2026-109518 (high). Both images move to the current `node:24-bookworm-slim` digest, which ships apt 2.6.2 and perl-base 5.36.0-7+deb12u4 on Node 24.22.2, so the pinned perl-base upgrade step is dropped.
- 73a8aa7: Raise the `@hono/node-server` override to `^1.19.18` so the server and worker images resolve the fix for GHSA-jpvv-r467-5p4w, where a raw backslash in the request path was parsed as `/` and a path-based rule at a reverse proxy could see a different path than the app (#407). Consumers that install `@3ngram/server` from npm need the same override in their own workspace, because pnpm overrides do not travel with published packages.
- f618fca: Record tenant-bound producer links when proposals create facts, edges, or lifecycle events. Existing rows retain unknown provenance.
- Updated dependencies [1e7e396]
- Updated dependencies [f618fca]
- Updated dependencies [e38d139]
- Updated dependencies [7c290e0]
- Updated dependencies [e5d7d44]
  - @3ngram/core@0.18.0
  - @3ngram/schema@0.15.0

## 1.12.0

### Minor Changes

- 8fbe81f: Add `userMemoryCount` to the read-only onboarding status. Count live memories while excluding the genuine system-created welcome seed using its content hash and creation provenance. User-authored welcome lookalikes count; archived and superseded versions do not. This lets onboarding ignore delayed seed creation without writing during page rendering.

  Return a typed creation outcome from explicit welcome seeding so the dashboard can distinguish a new seed from an existing, possibly archived copy. Archived copies remain archived.

### Patch Changes

- Updated dependencies [8fbe81f]
  - @3ngram/core@0.17.0

## 1.11.0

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

- e1171f5: `get_facts` no longer returns a fact as current after the memory that asserted it was superseded through `revise` or archived (#369).

  - **Current reads** require a live parent memory: not superseded and not archived.
  - **`asOf` reads** require that the parent had not been superseded at the requested instant. Archive has no timestamp, so it does not hide facts from time travel.
  - **`range` reads** are unchanged and still return every generation.

  `revise` cannot carry facts, so revising a memory retires its facts. Write a still-true value again through `remember` to keep it current.
- 081f4d3: Refuse fact proposals from retired sources before changing current facts, serialize retention acceptance with account erasure, and exclude both sides of open retention proposals from conflict candidates.
- 12540a7: The `review_proposals` tool description names all four proposal kinds (consolidation edges, extracted facts, resolution proposals, retention proposals from the forgetting pass) instead of two. The tool-selection embeddings are regenerated for the changed text, one consolidation scenario becomes a retention one so the five scenarios cover the kinds the tool reviews, and the eval gate passes at the current floors.
- Updated dependencies [87d0245]
- Updated dependencies [eb0b4ad]
- Updated dependencies [b16fc73]
- Updated dependencies [5ae8329]
- Updated dependencies [081f4d3]
- Updated dependencies [57551f2]
- Updated dependencies [df0c449]
  - @3ngram/schema@0.14.0
  - @3ngram/core@0.16.0
  - @3ngram/llm@0.5.0
  - @3ngram/config@0.7.0

## 1.10.1

No changes in this release.

## 1.10.0

### Minor Changes

- 48dcb4a: Add a per-tenant judgment opt-in (issue #225). The new table `user_judgment_policy` (migration 0043) has RLS and FORCE RLS, and its runtime grant is SELECT/INSERT/UPDATE. Core adds `isJudgmentEnabled`, `getJudgmentPolicy` and `setJudgmentPolicy`, and REST adds `GET` and `PUT /api/v1/settings/judgment`. The default is `off`, and there is no MCP surface. Account erasure resets the opt-in to `off`, and the account export includes it as `judgmentPolicy`. Nothing reads the opt-in yet. Each change appends a content-free `audit_log` row (`settings.judgment.set`, mode only) as a consent record.

  Self-hosters need the usual migration step. It creates the table and re-runs `provision-roles.sql`, which grants `app_user` access to it.
- b7175c4: The `/oauth/token` progressive-delay failure counter now follows `RATE_LIMIT_STORE` (#315): Redis keeps its MULTI INCR+EXPIRE counter, Postgres uses the sliding-window counter on `rate_limits`, and the per-process Map is used only for the memory store. Threshold, backoff cap and the 900 s sliding window are unchanged, and store errors still fail open with a warning. `oauthTokenRouter` takes `rateLimitStore` in place of `redis`, and `setExchangeFailureStore` replaces `setExchangeFailureRedis`. Closes #315.
- 2d36f37: `RATE_LIMIT_STORE=redis|postgres|memory` selects the server's rate-limiter store (#315). `postgres` backs every limiter with the `rate_limits` table on `DATABASE_URL`, and production then accepts a missing `REDIS_URL`. `redis` requires `REDIS_URL` and `postgres` requires `DATABASE_URL` in every environment. Unset keeps today's behaviour: Redis when `REDIS_URL` is set, in-memory outside production, a validation error in production. `memory` in production is an explicit single-replica opt-in that logs a boot warning; the server also refuses an implicit memory store in production at boot. `createRateLimiter` takes `store` in place of `redis`. Refs #315.
- 7dec400: Add resolution proposals, the session closer's mid band (issue #229). On the typed-judgment path, a briefed commitment judged plausibly completed (0.5 ≤ p < 0.9) is staged in the new `resolution_proposals` table instead of being resolved. The table (migration 0044) has RLS and FORCE RLS, holds one open proposal per commitment, has tenant-composite foreign keys to the memory and the session run, and is included in the export. `review_proposals` lists the new kind (output V3): `resolutionProposals` appears only when it is non-empty, `counts`/`totals` gain a `resolution` key, and accept/reject return `applied_resolution`/`rejected_resolution`. Accepting claims the proposal and then resolves the commitment through the shipped FSM-checked transition, recorded as the reviewer. A refused transition reopens the proposal. Only still-open commitments are staged, at most once per run. The input and the tool description are unchanged. Self-hosters need the usual migration step.

  Compatibility notes. MCP `review_proposals` cursors issued before this release are rejected as invalid input once, because the walk now binds the third kind. Restart such a walk from page 1. A client that strict-parses the V2 output, or switches exhaustively on `action`, has to admit the new `resolution` count key and the two new action literals.

### Patch Changes

- dc5dd43: Add `Gateway.decide()` for typed judgments and a Jev (TypeSafe AI) provider (issue #225). `createJevGateway` uses raw fetch with one bounded attempt and no retries. It checks every answer against the questions asked, and its errors carry counts only. `createOpenAIGateway().decide()` throws `NotImplementedError`. `composeGateway` routes `decide` to Jev, and the fake gateway records `calls.decide` with a fail-closed low default. New env vars `JEV_API_URL`, `JEV_API_KEY` and `JEV_MODEL` take an explicit model pin and refuse `-latest`. The new metered operation is `session.closer.decide`. Nothing calls `decide()` yet, and judgment stays off unless `JEV_*` is configured.

  Breaking for custom `Gateway` implementations: `decide` is now a required method. A wrapper or test double that implements `Gateway` by hand must add one. It can reject with `NotImplementedError('decide')`, as the OpenAI gateway does.
- e141f6a: Security: nodemailer 10.1.4 (GHSA-85x2-q946-cp5h). Its address parser ended an angle-addr at the first `>` even inside a quoted local part, so a value like `<"a@evil.com>"@good.com>` could be delivered to a domain the header does not name. The server's mailer passes recipient strings straight to nodemailer (password reset, email verification, and `sendTransactionalEmail`, which a private surface reuses for its own notifications), so the fix applies. No API or behaviour change.
- Updated dependencies [0888ff0]
- Updated dependencies [1c874bf]
- Updated dependencies [dc5dd43]
- Updated dependencies [537811a]
- Updated dependencies [48dcb4a]
- Updated dependencies [6a3adf5]
- Updated dependencies [5ceaec4]
- Updated dependencies [2d36f37]
- Updated dependencies [7dec400]
- Updated dependencies [eee7fe3]
  - @3ngram/core@0.15.0
  - @3ngram/config@0.6.0
  - @3ngram/llm@0.4.0
  - @3ngram/schema@0.13.0

## 1.9.1

### Patch Changes

- 48b8972: Security: zod 4.6.6 (CVE-2023-54404, denial of service via unbounded array validation) on every package that pins it, and body-parser 2.4.0 under express (CVE-2026-111181, denial of service via an unhandled decompression stream error) through the workspace advisory override. The v1.9.0 release image scan blocked publication on both. body-parser 2.4.0 is newer than the 7-day registry cooldown, so it is a reviewed exact-version `minimumReleaseAgeExclude` entry until it matures. No API or behaviour change.
- Updated dependencies [48b8972]
  - @3ngram/schema@0.12.1
  - @3ngram/config@0.5.3
  - @3ngram/core@0.14.1

## 1.9.0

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
  - @3ngram/core@0.14.0
  - @3ngram/config@0.5.2

## 1.8.7

### Patch Changes

- 11bc620: Map every body-parser rejection to its client error instead of the generic 500 (#301). `express.json()` runs before any route, and until now only a malformed JSON body (`entity.parse.failed`) was special-cased to 400 `invalid_request`; an oversized body or an unsupported content encoding fell through to 500 `internal_error` and was logged as an unhandled server error. A body over the 100 KB default limit now returns 413 `payload_too_large`, an unsupported `Content-Encoding` or charset returns 415 `unsupported_media_type`, a corrupt or truncated compressed body (which body-parser wraps as a 400 with only the zlib `Z_*` code) and any other body-parser 4xx return 400 `invalid_request`, and each is logged at warn with the status and body-parser type only, never the body. Applies to `/mcp` and `/api/v1` alike, since both sit behind the same app-level parser.
- 555cb9f: Bump the database and HTTP runtime pins to the newest releases past the 7-day release-age cooldown: `drizzle-orm` 0.45.2 -> 0.45.4 and `pg` 8.21.0 -> 8.23.1 in `@3ngram/db`, and `hono` 4.13.11 -> 4.13.13 in `@3ngram/server`. `drizzle-orm` 0.45.3 only adds a Netlify DB driver entry point, and 0.45.4 fixes explicit `.prepare(name)` on the `postgres-js` driver; the `node-postgres` driver this package uses is unchanged apart from the version string. `pg` 8.22/8.23 add opt-in `sslnegotiation=direct` and query pipelining (both off unless configured), rewrite the Bind message serializer, warn on an invalid `Date` parameter, and stop treating every extended-protocol `Sync` as a disconnect, so a socket reset on a pooled client now surfaces as the underlying `ECONNRESET` error instead of being swallowed until `Connection terminated unexpectedly`. `withTenant()`'s `set_config(..., true)` path is unchanged, `pg-pool` stays at 3.14.0, and `ssl` still defaults to off. `hono` 4.13.12/4.13.13 fix `etag`, `combine` and JSX details and add `hono/mount`; the engine does not import Hono directly (the pin governs the transitive `@hono/node-server` peer). The private platform pins `drizzle-orm` 0.45.2, `pg` 8.21.0 and `hono` 4.13.11 exactly; it must move all three to these versions in lockstep at its next engine adoption. Moving `drizzle-orm` alone is not enough, because its `pg` peer would still split it into two typed copies.
- dfd382f: Bump the `express` pin from 5.2.1 to 5.3.0 (published 2026-10-09, past the 7-day release-age cooldown). 5.3.0 stops `res.send()` adding `Content-Length` when a `Transfer-Encoding` header is already set, lets `req.fresh` revalidate QUERY requests, adds a doctype and title to HTML redirect bodies, and moves to `content-type` 2.0 (a faster parser; `res.send()` now keeps existing `Content-Type` parameters when it appends the charset and no longer throws on an unparsable `Content-Type`) with `type-is` 2.1 and `content-disposition` 2.0.1. It also raises its own `qs` floor to `^6.16.0` and `proxy-addr` to `^2.0.8`, which the engine's advisory overrides already enforce. No route, body-parser or error-handling behaviour changes: the server suite passes unchanged. The private platform mounts its own routers into this app and pins `express` exactly, so it must move to 5.3.0 in lockstep at its next engine adoption; a platform-only bump would put two `express` copies behind one app.
- @3ngram/core@0.13.4

## 1.8.6

### Patch Changes

- 6cda1b0: Remove the deprecated `@modelcontextprotocol/server-legacy` dependency. `POST /oauth/token` was its last user, and it now builds its RFC 6749 errors from `OAuthError` and `OAuthErrorCode` in `@modelcontextprotocol/server`. Every token-endpoint error response keeps the same HTTP status, JSON body, and headers, and the per-request outcome log line is unchanged; a new unit suite pins each error path byte for byte. With the package gone, `express-rate-limit` and `ip-address` leave the dependency graph, so the scoped `ip-address@<10.7.1` advisory override is dropped as well.
- 5d2543c: Move the MCP SDK packages together past the 7-day release-age cooldown: `@modelcontextprotocol/server` 2.0.0 -> 2.3.1 and `@modelcontextprotocol/node` 2.0.0 -> 2.1.1 (it requires server ^2.3.0), plus the test-only `@modelcontextprotocol/client` 2.2.0 -> 2.3.1, which leaves one `@modelcontextprotocol/core` (2.3.1) in the graph. The tool, prompt and resource-template surface clients list is byte-for-byte unchanged, and `/mcp` already builds one server per request, which server 2.3.0 now requires. Three wire behaviours change. `prompts/get` for `debrief` with `arguments` omitted now renders the prompt instead of failing with -32602, matching its advertised all-optional arguments. A 2026-07-28 POST without the `MCP-Protocol-Version` header is refused with 400 / -32020; SDK clients always send it. A legacy JSON-RPC batch of more than 100 messages is refused with 400 / -32600. `express.json()`'s 100 KB limit still applies before the SDK's new 4 MiB body bound.
- dfe6d68: Bump runtime dependencies to the newest releases past the 7-day release-age cooldown: `nodemailer` 10.0.12 -> 10.0.16 and `rate-limiter-flexible` 11.2.0 -> 11.2.1 in `@3ngram/server`, `pino` 10.3.1 -> 10.4.0 in `@3ngram/config`, and `@node-rs/argon2` 2.0.2 -> 2.2.2, `ipaddr.js` 2.4.0 -> 2.5.0 and `jose` 6.2.3 -> 6.2.12 in `@3ngram/core`. `@node-rs/argon2` 2.1.0 swapped its Rust backend from RustCrypto to argon2-rust; password hashes keep the same PHC format and parameters, and a unit test now verifies a hash minted by 2.0.2. 2.2.2 also drops the `wasm32-wasi` fallback package, so a platform without a prebuilt native binding (all linux gnu/musl x64/arm64, darwin and win32 targets still have one) no longer falls back to WASM. `ipaddr.js` 2.5.0 rejects malformed IPv6 literals it used to accept (a `::` that compresses no group, a group longer than four hex digits), which only narrows what the client-metadata fetch treats as an IP literal. `jose` 6.2.5-6.2.10 tighten JWS/JWT input validation; the RS256 access tokens this package signs and verifies are unaffected.
- 7ed5496: Security triage 2026-10-12: bump `@modelcontextprotocol/client` to 2.2.0 (GHSA-6qxp-vccf-f47h) and `vitest` to 4.1.11 in every workspace manifest (GHSA-82fw-gwwq-j7x9), re-cut the `js-yaml` overrides to 3.15.2 / 4.3.2 (GHSA-2883-xcg3-v3hh) and add a scoped `source-map-js@<1.2.2` override (GHSA-68fv-2mgg-jv7q). All four fixes are past the 7-day release-age cooldown. `sprintf-js` (GHSA-hp3w-g68c-fv3c) has no patched release and stays open.
- 34f1985: Bump `zod` from 4.4.3 to 4.6.5, the newest release past the 7-day release-age cooldown. Datetimes keep the zod 4.4.3 grammar: zod 4.5 began requiring seconds on any time with `Z` or an offset, so every datetime field now goes through the new `isoDateTime()` helper in `@3ngram/schema`, which supplies the 4.4.3 pattern. Minute precision such as `2026-01-01T06:15Z` still parses, the `invalid_format` issue is unchanged, and the emitted `date-time` pattern is byte-identical. `@3ngram/schema` gains two exports for this, `isoDateTime` and `IsoDateTimeOptions`. Remaining upstream changes: the email pattern is rewritten without lookaheads but accepts the same addresses (checked against 4.4.3 on edge cases such as `a..b@x.com` and `.a@x.com`); string length bounds count Unicode code points instead of UTF-16 code units, matching Postgres; a strict object with an unknown key and a bad value now reports both issues; and emitted JSON Schema (MCP `tools/list`, OpenAPI) writes a nullable primitive as `type: [T, "null"]` instead of a two-branch `anyOf`. Consumers that compose `@3ngram/schema` schemas or types with their own `zod` must move `zod` to 4.6.5 in lockstep: zod's declarations carry the minor version as a literal type, so passing a schema from one copy into another copy's `ZodType`, `z.array()` or `z.union()` fails to typecheck.
- Updated dependencies [dfe6d68]
- Updated dependencies [48c0ad5]
- Updated dependencies [34f1985]
  - @3ngram/config@0.5.1
  - @3ngram/core@0.13.3
  - @3ngram/schema@0.11.2

## 1.8.5

### Patch Changes

- 322ce13: Security triage 2026-10-06: bump `hono` to 4.13.11 and re-cut the `hono`, `ip-address` and `qs` advisory overrides (GHSA-gqvv-2mrq-wpjv, GHSA-g6gw-c38x-mqfc, GHSA-crvj-82cr-hjcx, GHSA-hxh3-vqpv-xpqv, GHSA-rpw4-54j3-4h4q, GHSA-2vr4-cq9g-pvrc, GHSA-j6r3-76f7-8jcv, GHSA-h3mg-xc3c-68pw, GHSA-x5fp-wj9c-mxmx, GHSA-4mjr-xmp4-gh2g). All ten were moderate-severity transitive findings under `@modelcontextprotocol/*`; every fix is past the 7-day release-age cooldown.
  - @3ngram/core@0.13.2

## 1.8.4

### Patch Changes

- 49abc82: Clear the release image scan that blocked v1.8.3. New advisories landed after v1.8.2: perl-base CVE-2026-13221 (critical), libpcre2-8-0 CVE-2026-103111 (high), proxy-addr CVE-2026-90711 (critical) and two nodemailer advisories (CVE-2026-90776, GHSA-v53p-9fqp-m79j). Both images move to the current `node:24-bookworm-slim` digest (libpcre2 10.42-1+deb12u2) and upgrade perl-base to 5.36.0-7+deb12u4 from Debian security until the base image catches up; proxy-addr is overridden to 2.0.8; nodemailer moves to 10.0.12, which keeps the transport API, requires Node 20+, and ships its own types, so `@types/nodemailer` is dropped.

## 1.8.3

### Patch Changes

- 063e312: Accept CIMD clients that prefer an unsupported token endpoint auth method but list `none` as supported. ChatGPT's connector now presents `client_id=https://chatgpt.com/oauth/client.json`, whose document declares `token_endpoint_auth_method: "private_key_jwt"` with `token_endpoint_auth_methods_supported: ["none", "private_key_jwt"]`. The schema pinned the method to the literal `none`, so the whole document failed as `metadata_invalid_document` and `/oauth/authorize` answered a bare `400 invalid_client`. The supported list is now authoritative when present and must include `none`; without it the declared method must be `none` or absent. The parsed document is still always a public client, so `/token` and the `oauth_clients` row are unchanged. Live documents for ChatGPT, claude.ai and Claude Code are pinned as schema test fixtures.

  `@3ngram/core` is republished because its published manifest pins `@3ngram/schema` exactly and `ClientMetadataResolver` parses documents with this schema at runtime; without a core release, an adopter would keep resolving CIMD documents with the old schema.

- Updated dependencies [063e312]
  - @3ngram/schema@0.11.1
  - @3ngram/core@0.13.1

## 1.8.2

### Patch Changes

- Re-cut of v1.8.1, whose tag was pushed against the wrong commit before its promotion had merged; the immutable tag ruleset makes that number unusable. No code change.

## 1.8.1

### Patch Changes

- eefaa05: Release images move to the current `node:24-bookworm-slim` digest, which carries libpcre2 10.42-1+deb12u1. The v1.8.0 release scan rejected the previous pinned digest on CVE-2026-86145 (libpcre2-8-0, high), so that tag is burned and v1.8.1 carries its content.

## 1.8.0

### Minor Changes

- f04e568: `get_memories` items carry `supersededBy`: the direct successor (`{ id, edgeType }`, edge type `supersedes` or `updates`) when the row is superseded, `null` otherwise (current, archived, or historical without a revision edge). Superseded means not archived, closed validity and a revision edge, the precedence REST history's `lifecycleState` applies; for active rows it matches `search`'s `superseded` flag, and an imported `updates` edge on a live row still reads `null`. One hop only; lineage remains on REST `GET /api/v1/memories/:id/history` (issue #223).
- 35bff20: `revise` gains a move disposition: `{ kind: "move", predecessorId, scope?, project?, tags? }` changes a memory's filing in place. No successor and no edge are written; content, topic, status, `valid_from`, `valid_to` and `recorded_at` are untouched, so a refile neither floods the target project's recent section nor breaks `asOf` reads. The change is audited by a `revise` memory event whose payload records scope, project and tag count before and after (tags themselves stay out of the INSERT-only event table because account erasure cannot reach it). AGENTS.md hard rule 1 gains this single carve-out. Superseded and archived rows can be moved too. A move that changes nothing writes nothing. The successor kind keeps its exact shape; the input schema is now a two-branch union, and the response's `memoryType`/`topic` come from the written or moved row (issue #233). The tool's one-line description still reads "never edits in place" until the tool-selection embeddings are regenerated; the field descriptions and the concept docs carry the move semantics.

### Patch Changes

- fd10617: `revise` inherits `scope`, `project` and `tags` from the predecessor when they are omitted, instead of defaulting to `personal`, no project and no tags. A revise that left out `scope` used to move a `work` memory out of its scope and drop it from its project briefing while closing the original. Explicit values still override. The MCP and REST responses now echo the filing the successor was written with (issue #222).
- Updated dependencies [f04e568]
- Updated dependencies [fd10617]
- Updated dependencies [35bff20]
  - @3ngram/schema@0.11.0
  - @3ngram/core@0.13.0

## 1.7.0

### Minor Changes

- 062c2ba: Read endpoints for agent-session rows and triage attempts (issue #203). `GET /api/v1/agent-sessions/{sessionRunId}` returns the bookkeeping row — identity, lifecycle timestamps, `activation_epoch`, triage status and `briefed_memories`, never the excerpt or the watermark ids — and `GET /api/v1/agent-sessions/{sessionRunId}/triage-attempts` returns the run's interactive nudge history. Both are read-only, tenant-scoped, and share the events endpoint's id boundary and error mapping (unknown/foreign run id → 400 `invalid_input`).

  The history is persisted by migration `0037_triage_attempt_log`: `agent_sessions.triage_attempt_log` records one `{attemptId, armedAt, finalizedAt?, outcome?}` entry per armed Stop-nudge attempt (appended by `triage/begin`'s arm, finalized by `triage/complete`), bounded at 50 entries dropping the oldest, with `triage_attempt_count` keeping the true total so a trimmed log is detectable. An entry nothing finalized stays open — an abandoned handshake is a different fact from a zero-write continuation. The closer's claims are deliberately not logged: the log measures the nudge, which is what the #166 validation bar's ignore-rate metric needs.

### Patch Changes

- Updated dependencies [61bc6bc]
- Updated dependencies [062c2ba]
  - @3ngram/config@0.5.0
  - @3ngram/core@0.12.0
  - @3ngram/schema@0.10.0

## 1.6.3

### Patch Changes

- b73ea9e: Bump `nodemailer` 9.0.1 → 9.1.1. Clears four runtime advisories on the mail transport: GHSA-2x7j-588g-ccc2 (high, quadratic address-list parsing enabling remote denial of service), GHSA-wmmp-3585-3rmp and GHSA-cc9r-2j5m-2m83 (medium, recipient-domain allow-list bypasses via IDN and RFC 5322 comment mis-parsing) and GHSA-8m3c-c648-2xjj (medium, `resolveContent()` bypassing `disableFileAccess`/`disableUrlAccess` on the legacy signature). The high advisory tripped the release image scan and burned the v1.6.2 tag before anything was published. Both 9.1.x releases are past the 7-day release-age window, so no exclusion entry is needed.

## 1.6.2

### Patch Changes

- a96fb41: Accept the ephemeral loopback port a native MCP client binds at `/oauth/authorize` (RFC 8252 §7.3), which unblocks Claude Code.

  Claude Code authenticates through a Client ID Metadata Document whose `redirect_uris` carry no port — `http://localhost/callback` and `http://127.0.0.1/callback` — and then presents `redirect_uri=http://localhost:<ephemeral>/callback`, because a native client cannot know its loopback port until it binds one. `resolveRegisteredRedirectUri` required a byte-exact match, so every Claude Code authorization ended as `400 invalid_client` with `reason=redirect_uri_mismatch` in the audit line. RFC 8252 §7.3 says the authorization server MUST allow any port at request time for loopback redirect URIs; exact matching violated that.

  A presented redirect URI now also matches when a registered URI is `http` on the same loopback host and the raw path and query are identical — the port alone may differ, on either side, so a registration that named a port no longer pins it. Hosts are compared as the URL parser normalizes them (`LOCALHOST` is `localhost`), but `localhost`, `127.0.0.1` and `[::1]` are three distinct hosts and never cross-match. Everything else is unchanged and still byte-exact: `https` URIs, non-loopback `http`, any difference in path or query, a fragment, and smuggled userinfo.

  The path and query are compared as PRESENTED rather than as URL-normalized components, so `/x/../callback` never matches `/callback`. That only holds while the raw string delimits the authority the way the parser does, so a URI carrying a character the RFC 3986 grammar forbids — a backslash above all, which the WHATWG parser reads as `/` — is refused outright instead of matched, and the authority ends at the first `/` OR `?`. Without those two rules `http://localhost\@evil.com/callback` and `http://localhost:5000?evil=1` would have matched registrations that named neither path nor query.

  `http://[::1]/callback` is now registrable: `redirectUriSchema` allowed http on `localhost` and `127.0.0.1` only, so an IPv6-only native client — which can bind no other loopback literal — was rejected at registration (DCR) or at its metadata document (CIMD) before port matching could ever run. RFC 8252 §7.3 names all three literals. The pattern is applied to WHATWG `URL.hostname`, which arrives bracketed and canonicalized, so matching `[::1]` admits every spelling of the IPv6 loopback and no other address; `[::2]`, `[fe80::1]` and `[::ffff:127.0.0.1]` are still rejected, and the presented string is still stored unmodified.

  A registered `redirect_uri` must now be an RFC 3986 URI string: any character outside printable ASCII, plus the printables the grammar excludes (`"`, `<`, `>`, `\`, `^`, `` ` ``, `{`, `|`, `}`), is rejected at the schema boundary and must be percent-encoded — `http://localhost/caf%C3%A9`, not `http://localhost/café`. RFC 6749 §3.1.2 already requires an absolute RFC 3986 URI, and both DCR and CIMD compose `redirectUriSchema`, so the rule lands on every registration path at once. It exists because the port matcher reads the raw path and query while the WHATWG parser reads the same bytes differently — `http://localhost\@evil.com/callback` MEANS `/@evil.com/callback` — and a character policy split across two layers would have relaxed the port for some accepted URIs and not others. `hasForbiddenUriCharacter` is exported so the port matcher can hold BOTH sides of a comparison to the same rule: the presented `redirect_uri`, which `authorizeRequestSchema` deliberately carries as an opaque string, and a row registered before this refine existed. A legacy row carrying such a character keeps byte-exact matching — exactly what it had before this release — instead of gaining a relaxation whose key could disagree with the parser. The constraint is still defined in one place; core imports it.

  The REQUESTED URI (ephemeral port included) becomes the effective redirect URI: it is what the 302 targets, what the authorization code is bound to, and what `/oauth/token` compares its `redirect_uri` against — so the client's own value round-trips unchanged. Resolution is idempotent, which is what the consent POST relies on when it re-resolves the hidden `redirect_uri` field. The omitted-`redirect_uri` path (exactly one registered URI) is untouched.

- Updated dependencies [a96fb41]
  - @3ngram/core@0.11.2
  - @3ngram/schema@0.9.1

## 1.6.1

### Patch Changes

- 7e254c8: Refuse an agent-session open on an account that was erased while the request was in flight.

  `openSession` took only `lockSessionAttach` and never consulted the account-deletion tombstone, so an authenticated `/open` that blocked past the erasure's bulk redaction could still INSERT a new `agent_sessions` row — selector and `briefed_memories` and all — or restamp the briefing fields on reopen. Both land user content after the write that is documented as the FINAL content write for the account (`packages/db/src/account-delete.ts`).

  It now takes the account-lifecycle advisory lock in SHARED mode and re-checks the tombstone under it as its first statement, throwing `AccountDeletedError`, which REST maps to `410 account_deleted`. Shared mode is the point: a session open must serialize against erasure, never against other session opens. Unlike the heartbeat's excerpt guard, which drops the excerpt and lets the structural lease refresh through, an open is refused outright — there is nothing left worth writing once its content is dropped.

  The heartbeat's own acquisition is hoisted above `lockSessionAttach` on the resurrect path, and only when the hook carries an excerpt. Requesting the two locks in opposite orders would otherwise close a deadlock cycle as soon as an erasure queued exclusively between them.

- Updated dependencies [7e254c8]
  - @3ngram/core@0.11.1

## 1.6.0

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
  - @3ngram/core@0.11.0
  - @3ngram/config@0.4.0

## 1.5.0

### Minor Changes

- 1f4c763: Add the hook-facing session-lifecycle REST surface (issue #166 step 5a): `POST /api/v1/agent-sessions/open`, `/close` and `/heartbeat`, plus `GET /api/v1/prompts/debrief`. All four address the row by the natural key `(agent, sessionId)` in the body or query — Stop and SessionEnd are separate processes that hold the harness conversation id and nothing else, so close carries no `activation_epoch` and nothing has to persist a local run-id mapping. The tenant always comes from the API key.

  `open` is idempotent by that natural key, which doubles as the request token: `startup` inserts at `activation_epoch` 1 and stamps the briefed rows the hook reports after its local truncate; a duplicate `startup` delivery with the same `project`/`scope`/`selector` changes nothing, and one with different values is a `409`. `resume` reuses the row, advances the epoch, reopens a closed or lease-expired row and refreshes the lease — without restamping the briefing. `close` sets `closed_at` once (a repeat echoes the first timestamp), deliberately freezes `last_seen_at` so `closed_at <= last_seen_at + lease` keeps identifying an explicit SessionEnd, and never clears an excerpt the closer has not consumed. `heartbeat` refreshes the lease monotonically, resurrects a closed or lease-expired row, and optionally snapshots the turn's bounded `last_assistant_message`.

  `GET /api/v1/prompts/debrief` renders the same debrief text the MCP `debrief` prompt serves — one renderer, two transports — and inlines the run's `briefed_memories` as an id → topic/status mapping so the model can tell which commitment to resolve. Instructions are server-authored and every caller- or tenant-supplied value renders inside a fenced JSON block whose fence grows past the longest backtick run in the payload; the MCP `debrief` prompt changed to the same delimited-data shape, so `scope` and `project` are no longer interpolated into its imperative sentences.

  The rendered resolve instruction is conditional on that mapping: with one, the prompt narrows resolution to the listed ids; without one — which is every MCP render, since a prompt carries no tenant data — it keeps telling the agent to resolve the commitments it completed, unchanged from before.

  Also hardens the native write-attach path: the re-read under the attach advisory lock is now `SELECT ... FOR UPDATE`, so a concurrent close cannot commit between the resurrect decision and the resurrect it justified and silently reopen an explicitly closed session. The close route is the first writer of `closed_at`, which is what made that race reachable.

- 54a7993: Add the server half of the Stop-nudge handshake (issue #166 step 7a): `POST /api/v1/agent-sessions/triage/begin` and `/triage/complete`. Both address the row by the natural key `(agent, sessionId)` in the body, with the tenant from the API key — Stop is a separate process that holds the harness conversation id and nothing else. The client half is the step 7b hook (`3ngram-hook stop`), which ships in this same release and calls these routes only behind `THREENGRAM_STOP_NUDGE=1` — the nudge remains default-off.

  `begin` decides on the SERVER and answers `armed`; the hook injects only when armed. The entry rule is `idle` always, `completed` and `expired` only on a re-arm signal (a provenance event for the run whose id is outside `last_triaged_event_ids`), `pending` hands back the attempt already in flight so a later Stop finishes it rather than double-injecting, and `overflowed` is terminal. `expired` deliberately behaves like `completed` for entry: a zero-write continuation must not nag on every later Stop. The debounce requires session substance — a minimum turn count (`SESSION_TRIAGE_MIN_TURNS`, default 3) **or** elapsed time since `opened_at` (`SESSION_TRIAGE_MIN_ELAPSED_MINUTES`, default 10) **or** that same untriaged-event signal. The thresholds are tunable; the condition is not optional. A decline is a 200 carrying a content-free reason; only an unknown natural key is a 404. Both routes hand the raw body to core, which parses it once — the single validation boundary `remember` already establishes; a transport only re-parses when it must echo a normalized value, and neither triage response does.

  `complete` absorbs whatever the continuation wrote: `completed` when the run produced provenance since the attempt began, `expired` when it produced none so the closer still runs, `overflowed` past the per-run event ceiling. The watermark it stamps is the FULL bounded visible set for the run, cumulative rather than the since-begin slice — storing only the slice would re-arm immediately on the events that armed the debounce. `since_begin` is a set difference against the set `begin` stamps when it arms, so it needs no second listing, no new column, and neither of the shortcuts the design rules out (`max(createdAt)`, or "ids greater than X in uuidv7 order" — a late-committing write can hold an earlier uuidv7). Both statements reuse the existing bounded `listSessionEvents` machinery and the `memory_events` expression index.

  A stale `complete` cannot clobber a newer attempt: the stamp is fenced on `triage_attempt_id` AND on the run still being `pending`, so a crashed hook retrying, a second Stop, or a closer that re-claimed the row after the lease expired mid-handshake all get a `409` instead. That last case is the coexistence boundary the fence exists for — the closer runs on closed rows and claims them by compare-and-set on the same column, while the handshake only ever runs on leased-open rows and never resurrects one, so a nudge can neither reopen a session the closer has claimed nor advance the epoch under it.

  Because `triage_attempt_id` now has two writers, the closer's claim also **retires an abandoned handshake, `pending` → `expired`**, and asserts `closed_at IS NOT NULL`. A closed row still marked `pending` is an attempt whose session ended before `triage/complete`, so `expired` — the existing word for a triage attempt that produced no completion, and unconditionally closer-eligible — is simply the truth. Without it, a resurrection (which preserves both columns) would republish the closer's token through `begin`'s `pending` reply and let the hook finalize an attempt whose session had already died, stamping `completed` — which is _not_ closer-eligible — off ordinary post-resurrection MCP traffic. The invariant it buys is that **`pending` means an interactive attempt is in flight, and nothing else**.

  A native write that attaches to a `completed` run now atomically restores `triage_status` to `idle`, folded into the same UPDATE the attach already runs — `completed` is not terminal. It costs no extra statement, no extra lock and no rescan of the stored set: the transaction is inserting a brand-new uuidv7 event id, which by construction cannot be in a watermark stamped before it existed.

### Patch Changes

- 1160f1a: Add `agent_sessions` and a `memory_events` sessionRunId index (issue #166 step 2). Import payloads reject the reserved `sessionRunId` key. Account erasure redacts session rows in place; the GDPR export includes them.
- 81fc321: `GET /api/v1/prompts/debrief` resolves `scope` and `project` from the session row when the query omits them. A caller that reconstructs the facets from its own environment cannot know a scope a tenant retrieval policy narrowed a `kind=all` briefing to, so the rendered prompt could name a scope the run was never briefed under — and an omitted `scope` on the resulting `remember` defaults to `personal`, filing the debrief outside the briefing that surfaced the work. An explicit query facet still wins; a row facet that is null renders the key absent, not `null`.
- 5af5010: Native writes accept optional `sessionRunId` and stamp `{ sessionRunId }` on audit events. Import still rejects the key. Unknown run ids fail the write; an explicitly closed row succeeds unattributed and is never resurrected; a stale lease resurrects then attaches, and a successful attach refreshes the lease. Concurrent writes carrying the same stale run id resurrect it exactly once — `activationEpoch` advances one step per resurrection, never one per writer, so a claim fenced at the new epoch stays valid. Omitted id uses the single leased-open session for the project. `POST /api/v1/memories/:id/archive` gains an optional body carrying the same field, and the SDK's `resolve()` takes an optional `{ sessionRunId }`. The SDK's `remember()` now takes/returns the facts-capable `RememberToolArgsV2`/`RememberToolOutputV2` types instead of the V1 pair. Resolving a commitment to the status it already holds stays idempotent but now validates a supplied `sessionRunId` too: such a request previously succeeded with an unowned or nonexistent id and is now rejected as invalid input, the same as every other native write. Lease refreshes are monotonic — a heartbeat or resurrect can only move `lastSeenAt` forward, so a slow writer cannot shorten a lease a later one already extended.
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

- 62317d9: Add the typed provenance read: `GET /api/v1/agent-sessions/{sessionRunId}/events` lists the audit events one agent-session run produced (issue #166 step 4). Items carry `id`, `memoryId`, `eventKind`, `actorKind`, `sessionRunId` and `createdAt` — this is a narrowing of the payload-redaction rule to exactly one key, read with a jsonb operator and parsed through `sessionProvenancePayloadSchema`; the memory-history DTO stays metadata-only. Pagination is a keyset on the uuidv7 event `id` with a bounded per-call `limit` and the per-run `MAX_SESSION_EVENT_IDS` ceiling, which reports `truncated: true` rather than paging past it. A run id this tenant does not own is rejected as invalid input, the same as on the native write path.

  `sessionRunId` now canonicalizes to lowercase at one shared boundary (`sessionRunIdSchema`), reused by native remember/revise, `resolve`, the archive body, the provenance payload and the new read. The accepted input set and every exported TypeScript type are unchanged — an uppercase UUID was always valid and still is — but a parsed value is now returned lowercased. This matters because the reader compares `payload->>'sessionRunId'` as text: an uppercase spelling used to clear the uuid-typed ownership check and then match nothing, returning an empty page for a run that has events.

- Updated dependencies [1160f1a]
- Updated dependencies [5af5010]
- Updated dependencies [809ae0e]
- Updated dependencies [62317d9]
- Updated dependencies [1f4c763]
- Updated dependencies [54a7993]
  - @3ngram/core@0.10.0
  - @3ngram/schema@0.8.0
  - @3ngram/llm@0.3.0
  - @3ngram/config@0.3.0

## 1.4.4

### Patch Changes

- 33d1a7f: Debrief and server instructions require one typed atom per remember, under the 2000-character cap. Optional `project` on the debrief prompt so writes can hit a project briefing.
- Updated dependencies [33d1a7f]
  - @3ngram/schema@0.7.3
  - @3ngram/core@0.9.3

## 1.4.3

### Patch Changes

- 8d36bfe: Pick up the patched `@hono/node-server` (1.19.14 → 1.19.17) for GHSA-frvp-7c67-39w9.

  The advisory is a `serve-static` path traversal reachable on Windows through an encoded backslash. `@hono/node-server` is not a declared dependency of this package — it arrives transitively as a regular dependency of `@modelcontextprotocol/node`, which the MCP HTTP transport relies on — so the fix lands as a scoped root override (`@hono/node-server@<1.19.15: ^1.19.15`) rather than a manifest bump. The workspace lockfile is what pins it, and the published `ghcr.io/b3dmar/3ngram` image builds from that lockfile, so the image carries the patched version from this release forward. The resolution is 1.19.17 rather than the advisory's 1.19.15 because 1.19.16 was never published.

  No source in this package changed, and no runtime behaviour moves with it. Consumers who resolve their own dependency graph rather than running the published image should confirm their own `@hono/node-server` resolves to >= 1.19.15 — an override or a lockfile refresh, since the vulnerable version is reached transitively there too.

## 1.4.2

### Patch Changes

- 851fa53: Tool output schemas now advertise open (`additionalProperties: true`) while the server keeps parsing them strict.

  **A cached catalog no longer breaks on an additive response field.** Every tool output object was `.strict()`, which Zod 4 emits as `additionalProperties: false` in the JSON Schema `tools/list` advertises. Clients cache that catalog for an hour, so ANY release that added a response field hard-failed every validating client for the whole TTL window — and nothing prompted an early re-fetch, because the failure is client-side _output_ validation rather than a `-32601`/`-32602` the client reads as staleness. That is the observed v1.4.1 incident: a session holding the v1.3.0 catalog called `get_facts` and died on `data/facts/0 must NOT have additional properties`, on a nested item object, from a purely additive field. Every object node reachable in all eleven tool output trees now carries `.meta({ additionalProperties: true })` — root envelopes, array item objects, union members, and section wrappers alike, since the incident failed at depth.

  **The runtime contract is unchanged.** `.meta()` moves metadata only: the objects stay `.strict()`, so the server still rejects an unknown key in a result it produced itself, and the search envelope's projection-homogeneity refinement still relies on its hit members being strict. `.loose()`/`.passthrough()` would have moved the runtime contract and were deliberately not used. The strictness suites in `packages/schema` pass unchanged.

  **Inputs stay closed, and the asymmetry is now locked by a test.** An unknown argument key remains a loud rejection — a silently dropped `scope` filter reads as a scope leak — so no input schema's advertisement moved a byte. The briefing/handoff `selector` union is the one object reachable from BOTH an input and an output tree (it is an argument AND an echo); the openness rides an output-side derivation, leaving the input union untouched. A registry invariant test walks every tool's emitted output schema asserting no `additionalProperties: false` at any depth, and asserts every input root still carries it.

  **The OpenAPI response schemas open up too — deliberately.** The generator reuses the same output schemas for REST responses, so `POST /api/v1/memories`, `POST /api/v1/search`, `GET /api/v1/facts`, `GET /api/v1/briefing`, and the revise/resolve responses now publish `additionalProperties: true`. The rationale is the same one: a REST reader compiled against an older spec should not break on a field that was only added. Request bodies and query schemas are untouched.

- 1ebd82c: Remove the self-imposed MCP surface caps; a gated eval replaces them.

  **`MAX_TOOLS = 12` and `MAX_PROMPTS = 2` are gone.** Both were 3ngram's own discipline, entered at the `v1.0.0` launch commit and sourced to nothing upstream — the specification defines no maximum tool count and paginates `tools/list`, and the pinned SDK enforces no limit. Neither constant was ever exported past its module and neither appears in the public API report, so there is no runtime or API change for any client: the server still registers exactly 11 tools and 2 prompts, with the same names, schemas, and annotations.

  **What replaced them is a measurement of the thing they proxied for.** The `tool-selection` eval slice moved from report-only to gated: `selection_accuracy_at_1` (0.8545) and `selection_margin` (0.1097) are recorded as floors, and `max_description_overlap` (0.6737, `briefing` ~ `handoff`) as a ceiling — a metric where lower is better, so `eval/fixtures/floors.json` gained a `ceilings` block with its own comparison rather than storing an inverted floor. A twelfth tool is no longer blocked; a twelfth tool whose description reads like an existing one now fails a required check, and the failure names the offending pair. This is the sequencing `docs/concepts/mcp-surface.mdx` prescribed — re-set the cap last, and record the reasoning as description overlap and selection accuracy rather than a number inherited from launch day — except that nothing was re-set to a new number, because a fresh figure with no measurement under it would have reproduced the original mistake higher up.

  `@3ngram/core` is included for a comment-only change: `write/archive.ts` justified its REST-only surface by citing hard rule 8 without its reason, which no longer reads correctly now that the rule is an evidence test rather than a count. No behavior changed in core.

  **The docs generator no longer arbitrates the surface.** `generate-mcp-reference.ts` threw above both ceilings, which put the argument in the one place that cannot measure either metric; the generated `docs/reference/tools.mdx` and `prompts.mdx` now cite the eval instead. `AGENTS.md` hard rule 8 became an evidence test (JTBD, regenerated surface snapshot, eval scenarios) with its enforcement named, alongside every other hard rule.

- Updated dependencies [851fa53]
- Updated dependencies [1ebd82c]
  - @3ngram/schema@0.7.2
  - @3ngram/core@0.9.2

## 1.4.1

### Patch Changes

- 483c658: Five correctness fixes to the facts, portability, and retrieval surfaces.

  **`fact_proposals` is now erased on account deletion.** Account deletion tombstones the `users` row rather than deleting it, so the FK's `ON DELETE CASCADE` never fires — a staged fact proposal kept its `subject`, `predicate`, `value`, and `rationale` through an Article 17 erasure. It is now redacted in place in the same transaction as `facts` and `consolidation_proposals` (redact-in-place, not DELETE: the runtime role has no DELETE grant on memory-domain tables). The erasure receipt gains a `factProposals` count on `DELETE /api/v1/account` and in the audit tombstone.

  **`fact_proposals` is now included in the portability export.** `GET /api/v1/export` carried `facts` and `consolidation_proposals` but not the staged proposals, which are user content that is not yet a `facts` row. The archive gains a `factProposals` section (and a matching `counts.factProposals`), read under the same repeatable-read snapshot as every other section.

  **Chronological search now rejects a `query` instead of silently ignoring it.** `order: 'chronological'` is an unranked enumeration and the core path takes no query argument, so a caller passing `{order: 'chronological', query}` was returned the whole live corpus as though it had been searched. A present `query` is now a validation error naming `order: 'relevance'` as the ranked alternative. Because `query` no longer bounds the scan, chronological order now REQUIRES at least one filter (previously "query or >=1 filter").

  **Fact write timestamps no longer truncate to milliseconds.** `validFrom`/`validTo` on a written fact accepted arbitrary fractional-second precision, but core converts them with `new Date()` (millisecond) on the way to microsecond-precision Postgres columns — a finer instant silently moved the boundary of a bi-temporal window. Both bounds are now capped at 3 fractional-second digits and REJECTED beyond it, matching the facts-range read bounds, with the limit advertised in the field descriptions.

  **Imported `updates` edges no longer mark live memories superseded.** The `superseded` flag and its ranking tier-penalty counted any incoming `supersedes`/`updates` edge, but the import contract forbids `closePredecessorAt` on an `updates` edge — so every imported `updates`-edge target stayed live (`valid_to IS NULL`) yet read `superseded: true` and was demoted in ranking. The predicate now requires BOTH a revision edge AND closed validity, the same definition `memory_history`'s `lifecycleState` applies, so search and history can no longer disagree about the same row. Genuine revisions are unaffected: the revise path closes `valid_to` for both edge kinds.

- Updated dependencies [483c658]
  - @3ngram/core@0.9.1
  - @3ngram/schema@0.7.1

## 1.4.0

### Minor Changes

- c6a819c: `get_facts` gains a `range: {from?, to?}` window for chronological time-series reads over the bi-temporal facts table, on both the MCP tool and REST `GET /api/v1/facts`.

  `range` replaces (never appends to) the default live-only predicate with a half-open `[from, to)` valid-time overlap: a fact whose validity window overlaps the requested range is returned, including generations superseded inside it — the point of a time-series read over "what's currently true." Ordering flips to `valid_from ASC` (chronological) instead of the default `recorded_at DESC` (recency); `range` and `asOf` are mutually exclusive point-in-time vs. window modes, enforced at the schema boundary (empty range object rejected, mirroring `asOfSchema`; an inverted `from`/`to` range rejected rather than silently returning empty, per issue #58's REST/MCP parity precedent). Each bound is also capped at millisecond precision (issue #58 item 2's fix, applied here too): `valid_from`/`valid_to` are microsecond-precise in Postgres, so a sub-millisecond bound would silently truncate up to the next whole millisecond and let an already-ended generation leak into the window. The existing `DEFAULT_FACTS_LIMIT`/`MAX_FACTS_LIMIT` bounds still apply in range mode.

  Every returned fact now also carries `recordedAt` (transaction time) — an additive, output-only widening useful for telling apart same-window generations recorded at different instants.

  Deliberately out of scope: a `valid_from` index (the sort is accepted at current volumes) and a scope axis on `get_facts` (the facts table has no scope column — continuing issue #47's open item). The SDK `getFacts` client and the CLI `facts` command do not yet expose the `from`/`to` range axis (REST/MCP only for now); follow-up planned.

- 88ee7d4: mcp/rest: expose structured facts on remember

  `remember` now accepts the measurable claims a memory states, on both
  transports. Pass `facts` as subject/predicate/value triples and the response
  returns a `factIds` array; `get_facts` can then read those claims back directly
  instead of re-parsing prose.

  Fact values are text, so the unit belongs in the predicate and each fact holds
  one measure — subject `lift.back_squat`, predicate `top_set.weight_kg`, value
  `98`, not a predicate `top_set` carrying `98kg x 3`. A later range read is only
  comparable across entries if every writer follows that convention, so it is
  stated in the tool description, the server instructions, and the data model doc.

  Validity instants are ISO-8601 strings: an MCP server publishes its input schema
  as JSON Schema, which has no date type. A `validTo` requires a `validFrom`, and
  at most 16 facts ride one write.

  `factIds` is present only when facts were written, so every existing response is
  byte-identical and the V1 output schema still parses it. The V2 contracts are
  composed beside the shipped ones rather than replacing them.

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

- Updated dependencies [c6a819c]
- Updated dependencies [88ee7d4]
- Updated dependencies [4ed7e25]
- Updated dependencies [4cd03d4]
- Updated dependencies [1d9a420]
- Updated dependencies [318025a]
  - @3ngram/schema@0.7.0
  - @3ngram/core@0.9.0

## 1.3.0

### Minor Changes

- 0484afe: mcp: complete scope names from the tenant's own facets

  The server now declares the `completions` capability and answers
  `completion/complete` for the `debrief` prompt's `scope` argument, offering the
  tenant's real scope names filtered by what has been typed. Previously a client
  had no way to discover them, so users typed scopes from memory and a typo
  silently matched nothing.

  It is an adapter over the existing `listMemoryFacets`, with the same guards the
  REST facets route carries: the tenant comes from verified auth rather than the
  request, `memory:read` is enforced fail-closed, and the access gate runs before
  the read. A caller that may not read completes to an empty list rather than an
  error.

- a8408b8: mcp: serve memory bodies as a cacheable resource

  Adds `threengram://memory/{id}` — `resources/templates/list` plus
  `resources/read` — so a client that pulled a `truncated: true` search hit can
  cache the full body instead of re-calling `get_memories` every session.
  `resources/read` is cacheable on protocol revision 2026-07-28, which is what
  makes this worth serving; resources also consume no slot against the 12-tool cap.

  The body carries only fields that never change after write (content, topic,
  type, scope, project, recordedAt) and deliberately omits lifecycle state
  (status, validity, commitment status, tags), which is what allows a 24-hour
  `cacheScope: private` TTL without ever serving a stale answer. Reads enforce the
  same tenant, read-scope, and access guards as the read tools, and an id
  belonging to another tenant is indistinguishable from one that does not exist.

  `resources/list` returns nothing by design — enumerating a tenant's corpus is
  the firehose the no-firehose rule exists to prevent.

### Patch Changes

- fd79244: mcp: describe the server to clients

  The server now advertises `instructions` on `server/discover` — a short usage
  policy telling the model to open with `briefing`, to search before asserting
  something is unknown, that memory is append-only (use `revise`, never rewrite),
  and that scope/project decide what later reads return. Previously the only
  guidance an agent received was 11 individual tool descriptions with no
  cross-tool framing.

  Every tool now declares annotations (`readOnlyHint`, `destructiveHint`,
  `idempotentHint`, `openWorldHint`), so a client can auto-approve a read like
  `search` instead of prompting for it the same way it prompts for a write.
  `destructiveHint` is `false` on every memory write, which is accurate:
  supersession is append-only and never destroys memory data.

- 139473c: mcp: close two 2026-07-28 specification MUSTs

  `server/discover` now advertises the same one-hour `cacheScope: 'public'` hint the
  tool and prompt catalogs carry. It previously fell through to the SDK's defaults
  (`ttlMs: 0`, `cacheScope: 'private'`), so clients treated discovery as immediately
  stale and re-probed on every reconnect.

  `/mcp` now validates the `Origin` header. A request with no `Origin` is allowed —
  non-browser clients do not send one — and a present `Origin` must appear in the
  allowlist (`WEB_APP_URL` plus the new optional `MCP_ALLOWED_ORIGINS`) or the request
  is refused with `403` before authentication runs. With neither variable configured
  the allowlist is empty, so any browser origin is rejected; non-browser clients are
  unaffected.

- 43a200c: Add `GET /api/v1/version`, returning the running server's package version, so deploy tooling can tell a finished rollout from one still in flight.

  Nothing previously exposed build identity over HTTP: `/health` reports liveness and `/ready` reports readiness, but neither says _which build_ answered. A post-deploy probe therefore could not distinguish a completed rollout from an in-flight one, and would happily verify the **previous** build while reporting success — a green light for code that was never exercised.

  **Authenticated, like every `/api/v1` route.** It sits behind `apiOrSessionAuth`, so the exact version is never disclosed on an unauthenticated surface; this matches `/ready`, which logs RLS violations server-side but deliberately keeps catalog and role detail out of its HTTP response. Deploy tooling authenticates anyway.

  **Deliberately ungated.** The response is the server's own build identity — not memory, not memory-derived, not tenant data — so no access gate applies. Staying ungated also keeps it orthogonal to the `AccessGate`: a deploy probe must remain answerable when the gate itself is broken, which is exactly the incident in which an operator most needs to know what is running.

  The value comes from the existing `SERVER_VERSION` (read from `apps/server/package.json` at runtime), so it cannot skew from the published package version at a release; a test asserts that against `package.json` directly rather than against the constant.

  Adds `versionResponseSchema` / `VersionResponse` to `@3ngram/schema` and the corresponding `getVersion` operation to the generated OpenAPI document.

- Updated dependencies [139473c]
- Updated dependencies [43a200c]
  - @3ngram/config@0.2.6
  - @3ngram/schema@0.6.4
  - @3ngram/core@0.8.6

## 1.2.7

### Patch Changes

- 61d9394: Correct the `remember` tool description, which had gone stale after the combined selector shipped (issue #71). It asserted flatly that "a memory written with a NULL project never matches a project filter", which stopped being true once the `scope_project` selector gained `includeUnscoped: true` — `briefing` and `handoff` were updated at the time; `remember` was missed, so the write surface was telling agents the opposite of what the read surface does.

  The description now distinguishes the two cases precisely: the bare `project` selector is still never widened, and only `scope_project` with `includeUnscoped: true` opts NULL-project memories back in. It also drops a dangling `(issue #244)` citation, which referenced an internal tracker item that means nothing to a reader of the public tool surface.

  Tool descriptions are standing context on every MCP connection, so the regenerated surfaces (`docs/reference/tools.mdx`, `eval/fixtures/transport-surfaces.json`) and the recorded transport-cost floors move with it: +13 surface tokens, +104 per-task uncached, +26 per-task cache-effective.

- Updated dependencies [1263111]
  - @3ngram/core@0.8.5

## 1.2.6

### Patch Changes

- Keep `engines.node` at `>=22`. The Node 24 work should only have moved what we build, test and ship on — CI and the container base — not what consumers must run. Nothing in this closure uses a Node 24 feature, and Node 22 is supported upstream until 2027-04-30, so raising the published floor would have hard-failed Node 22 consumers on a patch release. Raising it becomes a deliberate major when there is a reason.
- Updated dependencies
  - @3ngram/core@0.8.4
  - @3ngram/schema@0.6.3
  - @3ngram/config@0.2.5
  - @3ngram/llm@0.2.4

## 1.2.5

### Patch Changes

- a3ac379: Declare `hono` explicitly at 4.12.34 and raise the `hono`/`postcss` advisory overrides. `hono` reaches this package as an optional peer of `@modelcontextprotocol/node`, which pnpm auto-installs and which pnpm overrides cannot reach — the server genuinely needs it at runtime for the MCP HTTP transport, so it is now a declared dependency rather than an implicit one.
- 6e06cd6: Build, test and ship on Node 24 (Active LTS). CI, the release workflow and the server image base move to Node 24 — `node:24-bookworm-slim`, digest-pinned. `engines.node` deliberately stays `>=22`: nothing here requires a Node 24 feature, so consumers on Node 22 (supported until 2027-04-30) remain supported.
- Updated dependencies [6e06cd6]
  - @3ngram/core@0.8.3
  - @3ngram/schema@0.6.2
  - @3ngram/config@0.2.4
  - @3ngram/llm@0.2.3

## 1.2.4

### Patch Changes

- Updated dependencies [75ff6f4]
  - @3ngram/schema@0.6.1
  - @3ngram/core@0.8.2

## 1.2.3

### Patch Changes

- Updated dependencies [4d0d05d]
  - @3ngram/core@0.8.1

## 1.2.2

### Patch Changes

- 7af346c: Fix CIMD client resolution failing closed on IPv4-mapped DNS answers, and record why an `/oauth/authorize` request was rejected.

  `resolvePublicTarget` compared the DNS-reported address family against `ipaddr.process()`, which UNMAPS `::ffff:a.b.c.d` to its IPv4 form. A resolver reports that answer as family 6, so the unmapped kind (`ipv4` → 4) disagreed with it and a perfectly self-consistent answer was treated as forged: every Client ID Metadata Document fetch on such a resolver failed closed with `unsafe_address` before a socket was opened, surfacing as a bare `400 { "error": "invalid_client" }`. The agreement check now uses `ipaddr.parse()`, which preserves the wire form. The security boundary is unchanged — `isPublicClientMetadataAddress()` still unmaps via `process()`, so a mapped loopback or private answer is still rejected.

  `/oauth/authorize` now emits one structured, content-free line per REJECTED request (`oauth: authorize endpoint`) carrying a hashed `client_id_prefix` and a closed-set `reason` — `not_registered`, `metadata_*` for each CIMD failure class, `metadata_not_materialized`, `unsupported_grant_type`, or `redirect_uri_mismatch`. Previously every one of those returned an identical bare 400 with nothing written anywhere, so a stale registration and a metadata document that never loaded were indistinguishable in production logs. The response is unchanged (still a uniform `invalid_client`, no enumeration oracle); the reason is diagnostic only.

  `resolveOAuthClient()` takes a new optional `options.onFailure` callback carrying the `ClientResolutionFailure` reason. Existing two-argument callers are unaffected.

- Updated dependencies [7af346c]
  - @3ngram/core@0.8.0

## 1.2.1

### Patch Changes

- b75c2fd: Security: force transitive `ip-address` to 10.3.1 (CVE-2026-69192, HIGH — via `express-rate-limit` → `@modelcontextprotocol/server-legacy`) with a scoped pnpm override, matching the repo's advisory-fix pattern. The vulnerable 10.2.0 resolution blocked the v1.2.0 release image scan (fail-closed; nothing was published).

## 1.2.0

### Minor Changes

- ba229fa: Briefing bounds V2 (issue #45): core `briefing()` honours the caller-tunable `sectionLimit` (clamped to the server-side ceiling of 100) and a `sections` subset — un-requested sections are skipped entirely (fewer queries) and omitted from the result; every returned section now carries `hasMore` (`count > items.length`). Brief mode fetches only its top slice since exact counts ride the `count(*) OVER()` window. The MCP `briefing` tool registers the composed V2 input/output schemas; a legacy `{selector, mode}` call returns the same sections as before plus `hasMore`.
- cfb7d50: Handoff bounds V2 (issue #45): core `handoff()` honours the caller-tunable `sectionLimit` (default 25, clamped to the server-side ceiling of 100) and stops discarding the exact window totals the briefing-read queries already compute — the envelope now carries `counts: {decisions, commitments, preferences}` plus per-section `truncated` flags (`counts.X > X.length`). The MCP `handoff` tool registers the composed V2 input/output schemas; a legacy `{selector, generatedFor?}` call returns the same lists as before plus the additive totals.
- 657f224: Register the `get_memories` MCP tool (11th tool; the last slot stays reserved for `manage_context`): a batched full-content read for ids a `search`/`handoff` result surfaced with `truncated: true` — up to 20 ids, per-item content bounded at `maxContentChars` (default 10,000, ceiling 65,536), unknown/cross-tenant ids returned as `notFound` data instead of an error. The `search` and `handoff` tool descriptions now point truncated results at `get_memories`; docs drop the never-built `memory_ids` search claim and record the 11-tool surface.
- eb2ea4e: Per-user retrieval-scope policy store (issue #47, layer 1 of 3): a new `user_retrieval_policy` table (one optional row per user; RLS + FORCE, tenant-isolation policy, Zod-derived mode and consistency CHECKs) with `getRetrievalPolicy`/`upsertRetrievalPolicy` accessors under `withTenant()`. The policy is included in account portability exports and reset to the inert `off` state during tombstone-style account erasure. The schema contract lands in a bounded `retrieval-scope` module: the `set_retrieval_default` `configure_scope` action variant composed onto the shipped action union, the `retrieval_default_set` output variant, and the additive `describe_environment` `retrievalScopePolicy` report field. Storage + contracts only; read-path enforcement remains in the stacked core layer.
- 0790813: Retrieval-scope policy wiring (issue #47, layer 3 of 3 — closes the stack). The MCP transport resolves the user's policy at most once per request (a memoized thunk over core `resolveRetrievalPolicy`, paid only by the read tools) and injects it into search/briefing/handoff; `configure_scope` gains the `set_retrieval_default` action (write-scoped; a `default` scope must exist in the registry — typed not_found otherwise) and `describe_environment` reports `retrievalScopePolicy`. Results echo `appliedScope` exactly when the policy narrowed an unscoped call (schema successors: `searchToolOutputV3Schema`, `briefingToolOutputV4Schema`, `handoffToolOutputV4Schema`, `searchRestResponseV2Schema`, `dashboardSearchResponseV2Schema` — shipped schemas byte-identical); an unscoped read under mode `require` maps to a typed invalid_input naming the registered scopes (MCP isError; REST 400 with the recovery in `detail`). REST parity: `/api/v1/search`, `/api/v1/dashboard/search`, and `/api/v1/briefing` ride the same injected policy. The SDK and CLI preserve recovery detail, and human CLI search output reports a policy-applied scope. Docs, OpenAPI, the MCP reference, and the transport-cost fixture are regenerated in lockstep (frozen totals updated); the golden-set eval gate holds at floors.
- 2ecf3ab: Wire the `scope_project` selector onto the orientation transports (issue #46, layer 2 of 2): `briefing` and `handoff` register the V3 tool IO (`briefingToolInputV3Schema`/`handoffToolInputV3Schema` + matching outputs). Each V3 schema is rebuilt from its shipped base with `.extend(...)`, widening only the selector while reapplying the shared V2 fields and refinements (duplicate-section rejection and hasMore/counts identities), so every V2-valid payload parses identically. The REST `GET /api/v1/briefing` route accepts `kind=scope_project&scope=…&project=…&includeUnscoped=true|false` (only the literal strings coerce; anything else is a schema 400). Tool descriptions document the NULL-project semantics: a memory written without a project never appears through the bare `project` lens — `scope_project` with `includeUnscoped: true` is the explicit opt-in, and the bare variant is never widened. `docs/reference/tools.mdx`, the OpenAPI spec, and the transport-cost fixture + frozen totals are regenerated in lockstep.
- 16ea45a: MCP `search` cursor pagination + compact projection (issue #49, layer 2 of 2): the tool registers the composed `searchQueryV3Schema` / `searchToolOutputV2Schema` and routes through the same frozen-ordering machinery the dashboard uses (core `searchDashboardPage` + the shared server cursor codec). Page 1 freezes the ranked candidate pool into an opaque `nextCursor`; a continuation pages by position within it, so a mid-walk write or archive can never duplicate or skip a hit. The tool description documents the cursor's real context cost (~4-6 KB token) and the pool-exhaustion cap (`hasMore: false` means refine the query, not page harder). `projection: "compact"` omits `content`/`contentLength`/`truncated` per hit (~5x fewer tokens) for broad scans, pairing with `get_memories` for follow-up reads. A garbled cursor is a typed client error, never a 500. Fusion weights and ranking are untouched (eval gate holds at floors); `docs/reference/tools.mdx` and the transport-cost fixture are regenerated in lockstep.
- 8598b09: Filters V2 parity on the REST memories list (issue #48, layer 2 of 2): `GET /api/v1/memories` accepts `memoryTypes` (repeatable query param — string once, array when repeated, the same handling as `project`; mutually exclusive with the scalar `type`) and `recordedAfter`/`recordedBefore` (inclusive ISO recorded_at range bounds). The db `listConditions` narrows via `eq`/`inArray` and `gte`/`lte` on top of the ever-present live gate — the range narrows the live view, never widens it. OpenAPI spec regenerated from the schema.
- 1471fcb: Search filters V2 (issue #48, layer 1 of 2): the MCP `search` tool accepts two new candidate-narrowing filter axes — `memoryTypes` (an OR-set of memory types, 1–8 entries, mutually exclusive with the scalar `memoryType`) and `recordedAfter`/`recordedBefore` (an inclusive transaction-time range on `recorded_at` that narrows the live view WITHOUT lifting the active-only default — unlike `asOf`, it is not time travel). New composed `searchFiltersV2Schema`/`searchQueryV2Schema` in `@3ngram/schema` (the shipped V1 schemas are untouched); the db `rowEligibility` predicate gains `memory_type = ANY(...)` and `recorded_at >=/<=` branches spliced identically into every fusion leg (leg parity preserved); core threads the filters through unchanged. Fusion weights and ranking are untouched — filters narrow candidates pre-fusion only.

### Patch Changes

- 351aee0: Search cursor pagination + compact projection contracts (issue #49, layer 1 of 2): new composed `searchQueryV3Schema` in `@3ngram/schema` (own bounded module `search-cursor.ts`) adds `cursor` (opaque frozen-ordering continuation token) and `projection` (`full` default / `compact`, which omits the per-hit `content`/`contentLength`/`truncated` triple) onto the shipped `searchQueryV2Schema`; new `searchToolOutputV2Schema` adds `hasMore` + `nextCursor` with enforced consistency (`count === hits.length`; `nextCursor` present iff `hasMore`). The shipped V1/V2 schemas are untouched. The base64url cursor codec moves from `apps/server/src/rest/cursor.ts` to the shared `apps/server/src/cursor.ts` so the MCP search tool (layer 2) can reuse it. No ranking changes; the frozen-ordering core path (`searchDashboardPage`) is reused as-is.

  Review hardening: `searchToolOutputV2Schema` additionally enforces one projection per page (a mixed full/compact `hits` array is rejected), and continuation cursors are now BOUND to the search that issued them — the cursor payload gains an optional `fp` fingerprint (truncated sha256 of the normalized query + filter set) that issuance populates and continuation verifies, rejecting a cursor replayed under a changed query/filters with a typed 400 (`CursorQueryMismatchError`) instead of silently re-paging the old frozen ordering. `fp` is optional with verify-when-present semantics: fingerprint-less cursors minted before this change stay valid.

- 1663683: Recorded-range hardening (issue #58): the recordedAfter/recordedBefore pair is now validated by one shared rule set (`recordedRangeIssues` in `packages/schema/src/recorded-range.ts`) applied by BOTH transports — the MCP search schema (searchQueryV2Schema, carried into V3) and the REST `GET /api/v1/memories` query schema. The REST list now rejects an inverted range as a 400 (parity with MCP — previously an empty 200), and both surfaces reject a bound with more than 3 fractional-second digits instead of silently truncating it to JS millisecond precision (Postgres stores `recorded_at` at microsecond precision, so a truncated bound could leak a boundary row past an inclusive bound). `searchFingerprint` now hashes the post-parse query text verbatim — both transport query schemas trim at parse, so the fingerprint hashes exactly the text core embeds (no behavior change for schema-parsed callers).
- Updated dependencies [ba229fa]
- Updated dependencies [cfb7d50]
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
  - @3ngram/core@0.7.0
  - @3ngram/schema@0.6.0

## 1.1.3

### Patch Changes

- @3ngram/core@0.6.3

## 1.1.2

### Patch Changes

- 310e515: Make the production `DATABASE_URL` role-name check honor the `RUNTIME_DB_ROLE` environment variable (defaulting to `app_user`), matching the RLS readiness guard. A deployment whose runtime connects as a differently-named `NOBYPASSRLS` role now passes env validation instead of being rejected for not using `app_user`.
- Updated dependencies [310e515]
  - @3ngram/config@0.2.3
  - @3ngram/core@0.6.2

## 1.1.1

### Patch Changes

- cea2989: Make the runtime RLS guard's expected role name configurable via the `RUNTIME_DB_ROLE` environment variable (defaulting to `app_user`). This lets a deployment whose runtime connects as a differently-named `NOBYPASSRLS` role pass the readiness check, instead of the role name being hardcoded.
- Updated dependencies [cea2989]
  - @3ngram/core@0.6.1

## 1.1.0

### Minor Changes

- b88a6fa: Support Client ID Metadata Documents across OAuth discovery, authorization, token exchange, and grant management while retaining dynamic registration fallback.
- 8bf4847: Serve legacy and `2026-07-28` MCP clients from one stateless SDK v2 handler.

### Patch Changes

- 69a66b3: Add RFC 9207 issuer identification to OAuth authorization responses and metadata.
- 63ebb77: Tenant-isolation hardening (fail-closed runtime guard): add a runtime RLS guard that asks the live database whether isolation is provably in force — the connected role is the expected NOBYPASSRLS/non-superuser runtime role and FORCE ROW LEVEL SECURITY is set on the tenant-data tables (forced-table set derived from the migrations). Wire it into a new `/ready` readiness endpoint (503 when it fails, keeping a misconfigured instance out of rotation) and as a boot-time fail-fast so a broken DB config can never begin serving traffic. Replace the string-match proof with a behavioral integration test and make the migration-drift RLS/policy checks enumerate migrations dynamically so a new tenant table that enables RLS without a tenant_isolation policy fails automatically.
- dcc98b7: Add modern MCP catalog cache hints and bounded pre-parser header observability.
- 99be80f: Document the 2000-character content cap in the remember MCP tool description.
- Updated dependencies [d5080cd]
- Updated dependencies [b88a6fa]
- Updated dependencies [69a66b3]
- Updated dependencies [63ebb77]
- Updated dependencies [2eb1ca8]
- Updated dependencies [7c0c627]
- Updated dependencies [e5c1a2e]
- Updated dependencies [dcc98b7]
  - @3ngram/core@0.6.0
  - @3ngram/schema@0.5.0
  - @3ngram/config@0.2.2

## 1.0.2

### Patch Changes

- e18e4a2: Bound every non-health HTTP surface with a coarse per-IP rate limit and replace trailing-slash regular expressions with linear-time normalization.
- Updated dependencies [e18e4a2]
  - @3ngram/core@0.5.1
  - @3ngram/llm@0.2.2

## 1.0.1

### Patch Changes

- 4b6e545: Remove the unused npm toolchain from the production server image.

## 1.0.0

### Major Changes

- b956a15: Release the stable 3ngram v1 product line: MCP and REST server, worker,
  TypeScript SDK, and bare `3ngram` CLI.

### Minor Changes

- 3d1f0ec: Add the REST-only ARCHIVE lifecycle operation: `POST /api/v1/memories/:id/archive` flips an active memory of any type to `status='archived'` (leaving `valid_to` NULL, so the row lands in the archived bucket that `GET /api/v1/memories?status=archived` and `GET /api/v1/stats` read) and records an `archive` audit event in the same transaction. Adoption-gate Decision D: no MCP tool mirrors this surface.

### Patch Changes

- b956a15: Ship complete public package metadata, package-level license and notice files,
  and focused package READMEs. Add a working `3ngram --version` command.
- b956a15: Add billing-neutral, optional live-memory and active-MCP-client limit primitives
  with exact transactional enforcement, explicit transport errors, and an exported
  server compatibility sentinel. Omitted limits remain unlimited for self-hosting.
- Updated dependencies [b956a15]
- Updated dependencies [3d1f0ec]
- Updated dependencies [b956a15]
- Updated dependencies [b956a15]
  - @3ngram/config@0.2.1
  - @3ngram/core@0.5.0
  - @3ngram/llm@0.2.1
  - @3ngram/schema@0.4.1

## 0.8.0

## 0.7.3

### Patch Changes

- No-op release validating token-free npm publishing: OIDC trusted publishing via pnpm with provenance attestations.

## 0.7.2

### Patch Changes

- No-op release validating the npm trusted-publishing (OIDC) cutover: publishes via the registered trusted publisher instead of a token, with provenance attestations and per-package release tags.

## 0.7.1

### Patch Changes

- c2d9a99: Security dependency bumps: nodemailer 9.0.1 (direct), plus workspace overrides for hono 4.12.25, js-yaml 3.15.0, @opentelemetry/core 2.8.0, and esbuild 0.28.1 to clear the open Dependabot advisories.

## 0.7.0

### Minor Changes

- fb2487a: Reshape into a clean, self-hostable OSS core. Remove the billing/subscription surface and replace the `CloudExtension` seam with a neutral `Extension` seam (`resolveLimits` / `AccessGate` / `onAccountDeletion` / export enricher), all with no-op self-host defaults. Keep the budget cost-cap as a self-host feature. Consolidate docs into a single Mintlify tree and make CI fork-friendly (pgvector service container instead of hosted branches).

### Patch Changes

- Updated dependencies [fb2487a]
  - @3ngram/core@0.4.0
  - @3ngram/schema@0.4.0
  - @3ngram/config@0.2.0
  - @3ngram/llm@0.2.0

## 0.6.0

Initial public release.
