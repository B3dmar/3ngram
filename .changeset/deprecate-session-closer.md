---
'@3ngram/worker': minor
---

The session closer is deprecated. Its validation bar was measured and not met (issue #166), so `SESSION_CLOSER_ENABLED` stays default-off and the closer will be removed in a later release, together with the Stop nudge (`THREENGRAM_STOP_NUDGE`) and the triage routes only they use. While the flag is on, the worker now logs a deprecation warning: the resident worker once at boot, and the one-shot mode in each `session-sweep` run. Nothing else changes: the session sweep keeps closing crashed sessions and clearing excerpts whatever the flag says. The removal plan is in `docs/concepts/session-continuity.mdx`, under Deprecation.
