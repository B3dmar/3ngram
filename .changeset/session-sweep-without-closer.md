---
'@3ngram/core': minor
'@3ngram/worker': minor
---

The session lease-expiry sweep now runs whether or not `SESSION_CLOSER_ENABLED` is set. The Stop heartbeat stores the last assistant message on the session row either way, and before this change nothing cleared it while the closer was off (the default), so the excerpt of every session stayed stored. With the closer off the sweep closes crashed sessions, clears the excerpt of every closed session at its next run (at most 100 per tenant per run, so a backlog clears over several runs) and enqueues no closer. With the closer on nothing changes: excerpts still wait out the seven-day TTL. Operators: the resident worker now always registers the `session-sweep` scheduler, and the one-shot `node dist/once.js session-sweep` sweeps instead of exiting at once when the flag is off. `sweepSessions` in `@3ngram/core` gains an optional `closerEnabled` (default `true`), and `dbSessionSweepRepo` takes its enqueue port as optional; built without one, it refuses an enqueue.
