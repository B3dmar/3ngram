---
"@3ngram/core": patch
---

The OAuth provider's issuance observer may now be an async function without risk: a rejection it returns is dropped like a synchronous throw, instead of surfacing as an unhandled rejection after the token exchange returned (#569). The server's own observer is synchronous, so nothing changes for it.
