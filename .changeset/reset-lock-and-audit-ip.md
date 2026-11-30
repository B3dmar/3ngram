---
"@3ngram/db": patch
"@3ngram/server": patch
---

Lock `oauth_tokens` in `id` order inside `auth_reset_password` (migration 0050, #551) so password resets serialize in the same token lock order as erasure and disconnect, and omit `ip` on account-linked `token.issue` audit rows (#549).
