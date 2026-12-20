---
'@3ngram/db': minor
'@3ngram/schema': minor
'@3ngram/core': minor
'@3ngram/worker': minor
'@3ngram/server': minor
---

Remove the session closer's database layer (session-closer deprecation step 3, issue #673). `@3ngram/db` drops `session-closer.ts` and `session-triage.ts` (`listCloserCandidates`, `CloserCandidate`, `claimSessionTriage`, `finishSessionTriage`, `recordCloserFailure`, `readCloserSession`, `expireStaleExcerpts`, `closerBackoffDelayMs`, `CLOSER_ELIGIBLE_STATUSES`, `beginSessionTriage`, `completeSessionTriage`, `evaluateTriageEntry` and their types); `sweepExpiredLeases` and `sweepFloor` stay, now in `session-sweep.ts`, and return `SweptSession`. Attaching provenance or reopening a run no longer re-arms triage or resets the closer backoff. `last_message_excerpt` leaves the Drizzle schema and every read and write; the export keeps a `lastMessageExcerpt` key that is always `null`. `@3ngram/schema` drops the triage begin/complete and attempts schemas, `closerVerdictSchema`, `sessionCloserJobDataSchema`, `sessionCloserJobId`, `CLOSER_BACKOFF_*`, `SESSION_EXCERPT_TTL_MS` and `MAX_TRIAGE_TURN_COUNT`. `sweepSessions` only closes lease-expired runs: its result loses `excerptsExpired`, and the worker's sweep log line loses that field. **Run migration `0060` before deploying this release:** it sets every stored excerpt to `NULL` and keeps FORCE row level security on `agent_sessions`. It does not drop the column, because the previous release's code still names it while the new schema is live ahead of the deploy; the next release drops it.
