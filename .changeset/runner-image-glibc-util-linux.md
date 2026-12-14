---
"@3ngram/server": patch
"@3ngram/worker": patch
---

Apply pinned Debian 12 security upgrades for glibc (`libc6`, `libc-bin`, CVE-2026-136270) and util-linux (`bsdutils`, `libblkid1`, `libmount1`, `libsmartcols1`, `libuuid1`, `mount`, `util-linux`, `util-linux-extra`, CVE-2026-53613) in the server and worker runner images. The `node:26.13.1-bookworm-slim` base image has not been rebuilt with them yet.
