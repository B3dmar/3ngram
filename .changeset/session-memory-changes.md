---
"@3ngram/schema": minor
"@3ngram/db": minor
"@3ngram/core": minor
"@3ngram/server": minor
---

New route `POST /api/v1/agent-sessions/changes` (issue #773): what happened to the decisions, blockers and commitments a session was shown at SessionStart. It lists the ones superseded, archived, resolved, expired or reopened since the session was last told, at most 10 per call and each at most once. `POST /api/v1/agent-sessions/open` accepts an optional `watchedMemories` list of ids and states, stored in the new nullable column `agent_sessions.watched_memories` (migration 0064, run it before deploying). The account export includes the column and account deletion clears it. Older hooks work unchanged.
