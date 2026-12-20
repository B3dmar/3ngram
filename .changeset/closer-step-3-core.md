---
'@3ngram/core': minor
'@3ngram/llm': minor
'@3ngram/config': minor
---

Remove the session closer and the Stop-nudge triage logic (session-closer deprecation step 3, issue #673). `@3ngram/core` drops `closeSessionRun`, `dbSessionCloserRepo`, `renderCloserPrompt`, `isCloserEligible`, `selectResolvable`, the `Closer*` types and constants, `beginAgentSessionTriage`, `completeAgentSessionTriage`, `evaluateTriageEntry`, `getSessionTriageAttempts` and their types; `sweepSessions` now only closes lease-expired runs; the stored excerpts are cleared by the db layer's migration `0060` (no `closerEnabled` option, no enqueue port, no `enqueued` count) and `dbSessionSweepRepo()` takes no argument. `@3ngram/llm` drops the `session.closer` and `session.closer.decide` operations and `METERED_GENERATION_OPERATIONS`. `@3ngram/config` drops `loadSessionTriageConfig` and the `SESSION_TRIAGE_*` variables (a deployment that still sets them is unaffected; they are ignored). Resolution proposals, `review_proposals` and the debrief prompt stay.
