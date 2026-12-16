---
"@3ngram/server": patch
"@3ngram/worker": patch
---

Upgrade `login` and `passwd` in the server and worker images to the Debian 12 security fix for CVE-2026-150246, pinned until the `node:26.13.1-bookworm-slim` base ships it.
