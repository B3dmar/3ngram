---
'@3ngram/db': minor
'@3ngram/core': minor
---

Export `listAccountGrants`, `grantAccount` and `withdrawAccount` from `@3ngram/db` over the `account_grants` functions, and re-export `listAccountGrants` from `@3ngram/core/auth`. A deployment builds its `resolveActAs` hook on `listAccountGrants`; `grantAccount` and `withdrawAccount` are for operator code and must stay off request paths. `grantAccount` throws the new `AccountGrantRefusedError` (`same_user` or `unknown_or_erased`) when the database refuses the pair.
