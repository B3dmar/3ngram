---
'@3ngram/server': minor
---

Remove the Stop-nudge REST routes (session-closer deprecation step 3, issue #673): `POST /api/v1/agent-sessions/triage/begin`, `POST /api/v1/agent-sessions/triage/complete` and `GET /api/v1/agent-sessions/{sessionRunId}/triage-attempts` now answer 404. A `3ngram-hook` installed before this release with `THREENGRAM_STOP_NUDGE=1` treats the 404 as "no nudge" and its Stop still exits 0. `GET /api/v1/prompts/debrief`, the session open, close and heartbeat routes, and the run read stay.
