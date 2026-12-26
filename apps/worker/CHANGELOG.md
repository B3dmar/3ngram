# @3ngram/worker

## 1.20.0

### Patch Changes

- Updated dependencies [9100a04]
- Updated dependencies [08a0921]
  - @3ngram/schema@0.21.0
  - @3ngram/core@0.27.0
  - @3ngram/config@0.10.0

## 1.19.0

### Minor Changes

- f017aeb: Remove the session closer's database layer (session-closer deprecation step 3, issue #673). `@3ngram/db` drops `session-closer.ts` and `session-triage.ts` (`listCloserCandidates`, `CloserCandidate`, `claimSessionTriage`, `finishSessionTriage`, `recordCloserFailure`, `readCloserSession`, `expireStaleExcerpts`, `closerBackoffDelayMs`, `CLOSER_ELIGIBLE_STATUSES`, `beginSessionTriage`, `completeSessionTriage`, `evaluateTriageEntry` and their types); `sweepExpiredLeases` and `sweepFloor` stay, now in `session-sweep.ts`, and return `SweptSession`. Attaching provenance or reopening a run no longer re-arms triage or resets the closer backoff. `last_message_excerpt` leaves the Drizzle schema and every read and write; the export keeps a `lastMessageExcerpt` key that is always `null`. `@3ngram/schema` drops the triage begin/complete and attempts schemas, `closerVerdictSchema`, `sessionCloserJobDataSchema`, `sessionCloserJobId`, `CLOSER_BACKOFF_*`, `SESSION_EXCERPT_TTL_MS` and `MAX_TRIAGE_TURN_COUNT`. `sweepSessions` only closes lease-expired runs: its result loses `excerptsExpired`, and the worker's sweep log line loses that field. **Run migration `0060` before deploying this release:** it sets every stored excerpt to `NULL` and keeps FORCE row level security on `agent_sessions`. It takes a brief exclusive lock on `agent_sessions` and sets `lock_timeout = '5s'` for the migration transaction; if the lock is not granted in time the whole batch fails and rolls back, so retry it off-peak. It does not drop the column, because the previous release's code still names it while the new schema is live ahead of the deploy; the next release drops it. The UPDATE clears the live rows only: old row versions, WAL and point-in-time restore history keep earlier excerpts until vacuum or your retention removes them.
- 1726513: Remove the session closer job (session-closer deprecation step 3, issue #673). The resident worker and the one-shot `session-sweep` no longer enqueue, drain or run closer passes: the lease-expiry sweep closes expired leases only (the db layer's migration `0060` cleared the stored excerpts). `SESSION_CLOSER_ENABLED` now has no effect beyond one warning at boot (and per one-shot `session-sweep` run). A `session-closer` job an older worker left in Redis completes as a no-op (`{ skipped: 'closer-removed' }`). The model gateway builder moves from `closer-deps.ts` to `model-deps.ts`, unchanged, for the forgetting pass.

### Patch Changes

- Updated dependencies [fbb52a9]
- Updated dependencies [f017aeb]
- Updated dependencies [2bbf6e8]
  - @3ngram/core@0.26.0
  - @3ngram/llm@0.6.0
  - @3ngram/config@0.9.0
  - @3ngram/schema@0.20.0

## 1.18.0

### Patch Changes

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

### Minor Changes

- cdd2643: The session closer is deprecated. Its validation bar was measured and not met (issue #166), so `SESSION_CLOSER_ENABLED` stays default-off and the closer will be removed in a later release, together with the Stop nudge (`THREENGRAM_STOP_NUDGE`) and the triage routes only they use. While the flag is on, the worker now logs a deprecation warning: the resident worker once at boot, and the one-shot mode in each `session-sweep` run. Nothing else changes: the session sweep keeps closing crashed sessions and clearing excerpts whatever the flag says. The removal plan is in `docs/concepts/session-continuity.mdx`, under Deprecation.
- 3f794bd: The session lease-expiry sweep now runs whether or not `SESSION_CLOSER_ENABLED` is set. The Stop heartbeat stores the last assistant message on the session row either way, and before this change nothing cleared it while the closer was off (the default), so the excerpt of every session stayed stored. With the closer off the sweep closes crashed sessions, clears the excerpt of every closed session at its next run (at most 100 per tenant per run, so a backlog clears over several runs) and enqueues no closer. With the closer on nothing changes: excerpts still wait out the seven-day TTL. Operators: the resident worker now always registers the `session-sweep` scheduler, and the one-shot `node dist/once.js session-sweep` sweeps instead of exiting at once when the flag is off. `sweepSessions` in `@3ngram/core` gains an optional `closerEnabled` (default `true`), and `dbSessionSweepRepo` takes its enqueue port as optional; built without one, it refuses an enqueue.

### Patch Changes

- Updated dependencies [3f794bd]
  - @3ngram/core@0.24.0

## 1.16.1

### Patch Changes

- d1065db: Upgrade `login` and `passwd` in the server and worker images to the Debian 12 security fix for CVE-2026-150246, pinned until the `node:26.13.1-bookworm-slim` base ships it.

## 1.16.0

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

### Patch Changes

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
- eda76f2: Bump `bullmq` to 5.81.6 (Renovate update).
- Updated dependencies [b836f95]
- Updated dependencies [0ffe48f]
- Updated dependencies [6858b8e]
- Updated dependencies [a202ac8]
- Updated dependencies [50f1268]
  - @3ngram/llm@0.5.1
  - @3ngram/core@0.20.0

## 1.14.2

### Patch Changes

- 4e8f022: Raise the `@hono/node-server` override to `^1.19.19` so the server and worker images resolve the fix for GHSA-rmxm-3fg6-px4f, where `serveStatic` decoded the request path a second time (#407). 3ngram never calls `serveStatic`; the bump closes the advisory on the 1.x line without the MCP SDK 2.4 upgrade. Consumers that install `@3ngram/server` from npm need the same override in their own workspace, because pnpm overrides do not travel with published packages.
- Updated dependencies [57061c8]
- Updated dependencies [638f4dd]
  - @3ngram/core@0.19.1
  - @3ngram/config@0.8.2
  - @3ngram/schema@0.16.1

## 1.14.1

### Patch Changes

- 79ada0c: Build and run the server and worker images on Node 26 Active LTS (`node:26.13.1-bookworm-slim`, digest-pinned), up from Node 24. Node 26 no longer ships corepack, so the images install the pinned pnpm with npm. `engines.node` is unchanged: the published packages still support Node 22, 24 and 26.
- f992a6e: Pin the server and worker base image to `node:24.22.3-bookworm-slim` by digest (Renovate digest pin), replacing the floating `node:24-bookworm-slim` tag.
- Updated dependencies [d745345]
  - @3ngram/config@0.8.1

## 1.14.0

### Patch Changes

- Updated dependencies [1baf726]
  - @3ngram/schema@0.16.0
  - @3ngram/config@0.8.0
  - @3ngram/core@0.19.0

## 1.13.0

### Patch Changes

- bdb3c35: Clear the release image scan that blocked the 2026-11-05 promotion: apt and libapt-pkg6.0 2.6.1 in the pinned base carry CVE-2026-109518 (high). Both images move to the current `node:24-bookworm-slim` digest, which ships apt 2.6.2 and perl-base 5.36.0-7+deb12u4 on Node 24.22.2, so the pinned perl-base upgrade step is dropped.
- 73a8aa7: Raise the `@hono/node-server` override to `^1.19.18` so the server and worker images resolve the fix for GHSA-jpvv-r467-5p4w, where a raw backslash in the request path was parsed as `/` and a path-based rule at a reverse proxy could see a different path than the app (#407). Consumers that install `@3ngram/server` from npm need the same override in their own workspace, because pnpm overrides do not travel with published packages.
- Updated dependencies [1e7e396]
- Updated dependencies [f618fca]
- Updated dependencies [e38d139]
- Updated dependencies [7c290e0]
- Updated dependencies [e5d7d44]
  - @3ngram/core@0.18.0
  - @3ngram/schema@0.15.0

## 1.12.0

### Patch Changes

- Updated dependencies [8fbe81f]
  - @3ngram/core@0.17.0

## 1.11.0

### Minor Changes

- 5ae8329: Schedule the forgetting pass on the worker (docs/concepts/forgetting-pass.mdx), default off.

  - **`FORGETTING_PASS_ENABLED`** (default `false`, loaded with `loadForgettingPassConfig`) gates a daily `forgetting-pass` job at 04:30 UTC. It is a kill switch in the same way the closer's flag is: with it off the durable scheduler is removed and a residual job is a completed no-op.
  - **The one-shot worker** gains `node dist/once.js forgetting-pass`. It exits `0` without running while the flag is off, and `1` when a tenant's pass failed.
  - **Core** adds `forgetAllTenants`. It runs the pass for every tenant: a tenant without the judgment opt-in is skipped without reads, one tenant's failure is counted without stopping the others, and a missing judgment gateway ends the loop.
  - **Operations:** the job uses the closer's gateway and budget, built once per process. It only stages proposals for review and never changes a memory.

  The flag is wired through `.env.example`, `.env.selfhost.example` and both Compose files. The job is in the operate guide's job table.

### Patch Changes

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

### Patch Changes

- 812f329: The one-shot `session-sweep` (`node dist/once.js session-sweep`) now gives its closers the Jev judgment gateway when `JEV_API_KEY` and `JEV_MODEL` are set, as the resident worker does. Before this, the one-shot build dropped it, so tenants opted in to typed judgment (#225, #229) silently fell back to the `complete()` path on a cron schedule. Both worker modes now build the closer's gateway and budget with one shared function (`src/closer-deps.ts`).

## 1.10.0

### Minor Changes

- 51fc6a7: One-shot mode accepts `session-sweep` (#315): closers drain in-process after the sweep, deduped by (run, epoch), each as a last attempt so a failure stamps the row-level backoff once (#184).
- eee7fe3: Add a one-shot worker entrypoint, `node dist/once.js <consolidation|surfacing|gc-clients>`, for cron-style schedulers (#315). It runs one pass without Redis, closes the database pool, and exits 0 on success, 1 on failure, or 2 for an unknown job. The resident BullMQ worker (`node dist/index.js`) stays the default. `@3ngram/core` re-exports `closeDb`, and `@3ngram/config/otel` adds `flushObservability` to drain Sentry events before a deliberate exit.

### Patch Changes

- 1c874bf: `loadEnv` and `parseEnv` take an optional `{ role: 'server' | 'worker' }`. The worker now validates its env as role `worker`, which skips the server-only production requirements: `OAUTH_JWKS` (the worker signs no tokens) and `REDIS_URL` (only the server's rate limiter needs it; the resident BullMQ worker still fails at boot without it). `BASE_URL`, `LOG_HASH_SALT` and the `DATABASE_URL` checks still apply. With no argument, `loadEnv()` behaves as before (server role), and asking for a different role once the env is resolved throws. The exported `envSchema` is now the role-agnostic base and no longer carries the server-only production rules; validate through `parseEnv`/`loadEnv`. Closes #204, refs #315.
- dc5dd43: Add `Gateway.decide()` for typed judgments and a Jev (TypeSafe AI) provider (issue #225). `createJevGateway` uses raw fetch with one bounded attempt and no retries. It checks every answer against the questions asked, and its errors carry counts only. `createOpenAIGateway().decide()` throws `NotImplementedError`. `composeGateway` routes `decide` to Jev, and the fake gateway records `calls.decide` with a fail-closed low default. New env vars `JEV_API_URL`, `JEV_API_KEY` and `JEV_MODEL` take an explicit model pin and refuse `-latest`. The new metered operation is `session.closer.decide`. Nothing calls `decide()` yet, and judgment stays off unless `JEV_*` is configured.

  Breaking for custom `Gateway` implementations: `decide` is now a required method. A wrapper or test double that implements `Gateway` by hand must add one. It can reject with `NotImplementedError('decide')`, as the OpenAI gateway does.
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

- Updated dependencies [48b8972]
  - @3ngram/schema@0.12.1
  - @3ngram/config@0.5.3
  - @3ngram/core@0.14.1

## 1.9.0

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

- @3ngram/core@0.13.4

## 1.8.6

### Patch Changes

- 375496c: Bump the worker's queue stack: `bullmq` from 5.78.0 to 5.81.5, the newest 5.x release, and `ioredis` from 5.10.1 to 5.11.1, the version bullmq 5.81.5 pins and `@3ngram/server` already runs, so the lockfile now carries one ioredis copy. Both are past the 7-day release-age cooldown. The retry, terminal-removal and custom job id checks the worker's comments cite are unchanged in 5.81.5; the range adds blocking-connection recovery after a Redis or Sentinel disconnect, `upsertJobScheduler` fixes for `every` offsets and same-id re-upserts (the worker's schedulers use `pattern`), and fails, rather than requeues, a stalled job whose scheduler was removed. Since 5.81.2 BullMQ drops connection errors that no `error` listener receives, so the worker's Queue and Worker now register one each and log only the error name and queue name at `warn`: never the error object or its message, which can quote stored job data.
- Updated dependencies [dfe6d68]
- Updated dependencies [48c0ad5]
- Updated dependencies [34f1985]
  - @3ngram/config@0.5.1
  - @3ngram/core@0.13.3
  - @3ngram/schema@0.11.2

## 1.8.5

### Patch Changes

- @3ngram/core@0.13.2

## 1.8.4

### Patch Changes

- 49abc82: Clear the release image scan that blocked v1.8.3. New advisories landed after v1.8.2: perl-base CVE-2026-13221 (critical), libpcre2-8-0 CVE-2026-103111 (high), proxy-addr CVE-2026-90711 (critical) and two nodemailer advisories (CVE-2026-90776, GHSA-v53p-9fqp-m79j). Both images move to the current `node:24-bookworm-slim` digest (libpcre2 10.42-1+deb12u2) and upgrade perl-base to 5.36.0-7+deb12u4 from Debian security until the base image catches up; proxy-addr is overridden to 2.0.8; nodemailer moves to 10.0.12, which keeps the transport API, requires Node 20+, and ships its own types, so `@types/nodemailer` is dropped.

## 1.8.3

### Patch Changes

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

### Patch Changes

- Updated dependencies [f04e568]
- Updated dependencies [fd10617]
- Updated dependencies [35bff20]
  - @3ngram/schema@0.11.0
  - @3ngram/core@0.13.0

## 1.7.0

### Patch Changes

- 61bc6bc: The surfacing sweep no longer expires a commitment the moment its due date passes. A new `COMMITMENT_EXPIRY_GRACE_DAYS` setting (default 14, 0 restores the old behaviour) keeps an overdue commitment open (or waiting), and therefore visible in the briefing's overdue section, for that many days before the worker expires it (issue #221). Library callers of `surface()` and `sweepCommitments()` that omit the new optional argument keep the previous immediate-expiry semantics; `loadSurfacingConfig()`, `SurfacingPolicy`, `expiryCutoff()` and `LEGACY_SURFACING_POLICY` are new exports.
- 035de9a: Consolidation no longer re-proposes a settled pair. `findSimilarPairs` now excludes any candidate pair that already carries a proposal (proposed, applied or rejected) or a materialized edge, in either orientation. A rejection is final for that pair and an applied `extends`/`derives` edge is not proposed again on the next hourly run (issue #220).
- Updated dependencies [61bc6bc]
- Updated dependencies [062c2ba]
  - @3ngram/config@0.5.0
  - @3ngram/core@0.12.0
  - @3ngram/schema@0.10.0

## 1.6.3

## 1.6.2

### Patch Changes

- Updated dependencies [a96fb41]
  - @3ngram/core@0.11.2
  - @3ngram/schema@0.9.1

## 1.6.1

### Patch Changes

- Updated dependencies [7e254c8]
  - @3ngram/core@0.11.1

## 1.6.0

### Patch Changes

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

- Updated dependencies [6421161]
- Updated dependencies [05aa7ae]
- Updated dependencies [69059d7]
- Updated dependencies [67b0c02]
  - @3ngram/schema@0.9.0
  - @3ngram/core@0.11.0
  - @3ngram/config@0.4.0

## 1.5.0

### Patch Changes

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

- @3ngram/core@0.9.3

## 1.4.3

## 1.4.2

### Patch Changes

- Updated dependencies [1ebd82c]
  - @3ngram/core@0.9.2

## 1.4.1

### Patch Changes

- Updated dependencies [483c658]
  - @3ngram/core@0.9.1

## 1.4.0

### Patch Changes

- Updated dependencies [4ed7e25]
- Updated dependencies [4cd03d4]
- Updated dependencies [1d9a420]
- Updated dependencies [318025a]
  - @3ngram/core@0.9.0

## 1.3.0

### Patch Changes

- Updated dependencies [139473c]
  - @3ngram/config@0.2.6
  - @3ngram/core@0.8.6

## 1.2.7

### Patch Changes

- Updated dependencies [1263111]
  - @3ngram/core@0.8.5

## 1.2.6

### Patch Changes

- Updated dependencies
  - @3ngram/core@0.8.4
  - @3ngram/config@0.2.5

## 1.2.5

### Patch Changes

- Updated dependencies [6e06cd6]
  - @3ngram/core@0.8.3
  - @3ngram/config@0.2.4

## 1.2.4

### Patch Changes

- @3ngram/core@0.8.2

## 1.2.3

### Patch Changes

- Updated dependencies [4d0d05d]
  - @3ngram/core@0.8.1

## 1.2.2

### Patch Changes

- Updated dependencies [7af346c]
  - @3ngram/core@0.8.0

## 1.2.1

## 1.2.0

### Patch Changes

- Updated dependencies [ba229fa]
- Updated dependencies [cfb7d50]
- Updated dependencies [b704728]
- Updated dependencies [11d1916]
- Updated dependencies [eb2ea4e]
- Updated dependencies [a364654]
- Updated dependencies [1471fcb]
- Updated dependencies [cf088c1]
  - @3ngram/core@0.7.0

## 1.1.3

### Patch Changes

- @3ngram/core@0.6.3

## 1.1.2

### Patch Changes

- Updated dependencies [310e515]
  - @3ngram/config@0.2.3
  - @3ngram/core@0.6.2

## 1.1.1

### Patch Changes

- Updated dependencies [cea2989]
  - @3ngram/core@0.6.1

## 1.1.0

### Patch Changes

- Updated dependencies [d5080cd]
- Updated dependencies [b88a6fa]
- Updated dependencies [69a66b3]
- Updated dependencies [63ebb77]
- Updated dependencies [2eb1ca8]
- Updated dependencies [7c0c627]
- Updated dependencies [e5c1a2e]
- Updated dependencies [dcc98b7]
  - @3ngram/core@0.6.0
  - @3ngram/config@0.2.2

## 1.0.2

### Patch Changes

- Updated dependencies [e18e4a2]
  - @3ngram/core@0.5.1

## 1.0.1

## 1.0.0

### Major Changes

- b956a15: Release the stable 3ngram v1 product line: MCP and REST server, worker,
  TypeScript SDK, and bare `3ngram` CLI.

### Patch Changes

- Updated dependencies [b956a15]
- Updated dependencies [3d1f0ec]
- Updated dependencies [b956a15]
- Updated dependencies [b956a15]
  - @3ngram/config@0.2.1
  - @3ngram/core@0.5.0

## 0.8.0

## 0.7.3

## 0.7.2

## 0.7.1

## 0.7.0

### Patch Changes

- Updated dependencies [fb2487a]
  - @3ngram/core@0.4.0
  - @3ngram/config@0.2.0

## 0.6.0

Initial public release.
