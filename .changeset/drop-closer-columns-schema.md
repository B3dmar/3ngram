---
'@3ngram/server': minor
'@3ngram/db': minor
'@3ngram/schema': minor
---

**API and export change** (issue #728). The leftovers of the removed session closer and Stop nudge leave the code:

- `GET /api/v1/agent-sessions/{sessionRunId}` no longer returns `triageStatus`.
- `GET /api/v1/export` rows in `agentSessions` no longer carry `triageStatus`, `triageAttemptId`, `triageArmedAt`, `triageAttemptLog`, `triageAttemptCount`, `lastTriagedEventIds`, `needsLook`, `closerFailureCount` or `closerNextAttemptAt`. `lastMessageExcerpt` stays, always `null`.
- `@3ngram/schema` drops `agentSessionTriageStatusSchema`, `triageOutcomeStatusSchema`, `triageAttemptLogEntrySchema`, `MAX_TRIAGE_ATTEMPT_LOG`, their types, and the triage fields of `agentSessionRowSchema` and `agentSessionRunResponseSchema`.
- `@3ngram/db` drops the same columns, `agent_sessions_closer_idx` and the `triage_status` check from the Drizzle table, the triage fields of the run read and export rows, and the unused `stampedSessionRunId` / `stampedSessionEpoch` input of `transitionCommitment` with `SessionEpochFencedError`.

No migration: the database keeps the columns, the index and the check until a later release drops them.
