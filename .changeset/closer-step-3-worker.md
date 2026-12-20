---
'@3ngram/worker': minor
---

Remove the session closer job (session-closer deprecation step 3, issue #673). The resident worker and the one-shot `session-sweep` no longer enqueue, drain or run closer passes: the lease-expiry sweep closes expired leases only (the db layer's migration `0060` cleared the stored excerpts). `SESSION_CLOSER_ENABLED` now has no effect beyond one warning at boot (and per one-shot `session-sweep` run). A `session-closer` job an older worker left in Redis completes as a no-op (`{ skipped: 'closer-removed' }`). The model gateway builder moves from `closer-deps.ts` to `model-deps.ts`, unchanged, for the forgetting pass.
