---
"@3ngram/schema": patch
"@3ngram/db": patch
"@3ngram/core": patch
"@3ngram/server": patch
"3ngram": minor
---

Require an explicit tenant-owned `sessionRunId` to attach, heartbeat, or resurrect a session run on native memory writes (`attachSingleOpen` removed). Omitting `sessionRunId` now behaves like `null`: writes save unattributed without borrowing or refreshing any unrelated open run (including across sole-open foreground runs, `2 -> 1` close/expiry transitions, and `project: null`), resolution/retention proposal acceptance passes `sessionRunId: null`, and `3ngram remember` defaults `sessionRunId` to `null` with a new optional `--session-run-id <uuid>` flag.
