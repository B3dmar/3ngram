---
'@3ngram/server': minor
'@3ngram/schema': minor
'@3ngram/core': minor
'@3ngram/db': minor
---

Closer deprecation, step 2, shipped as two pull requests in one release. The Stop hook (`3ngram-hook stop`, #679) no longer sends the turn's `last_assistant_message`: the heartbeat body is the session's natural key and nothing else. The heartbeat route (#678) (`POST /api/v1/agent-sessions/heartbeat`) now ignores `lastMessageExcerpt` and never writes `agent_sessions.last_message_excerpt`, so a new session carries no excerpt. The key is still accepted, with no length bound and no minimum, because a hook installed before this release keeps sending it and a rejection would cost that turn its lease refresh. Rows written earlier keep their excerpt until the sweep or the closer clears it. The heartbeat also stops taking the shared account-lifecycle lock, since it writes no user content. Operators: deploy this only once `SESSION_CLOSER_ENABLED` is off, because with the closer on, sessions opened afterwards reach it with no excerpt. Step 3 removes the closer, the Stop nudge, the triage routes and the column. The plan is in `docs/concepts/session-continuity.mdx`, under Deprecation.
