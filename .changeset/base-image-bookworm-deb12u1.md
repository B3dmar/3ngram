---
"@3ngram/server": patch
"@3ngram/worker": patch
---

Refresh the `node:26.13.1-bookworm-slim` base image digest and apply pinned Debian 12 security upgrades (`libpam-modules`, `libpam-modules-bin`, `libpam-runtime`, `libpam0g`, `libzstd1`, `zlib1g`) in the server and worker runner images.
