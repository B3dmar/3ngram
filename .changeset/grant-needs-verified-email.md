---
'@3ngram/db': minor
---

`grantAccount` now refuses an account with no verified email and writes nothing, a new label for an existing grant included: it throws `AccountGrantRefusedError` with the new reason `unverified_account` (issue #653). A caller that matches on `reason` needs to handle it. `withdrawAccount` is unchanged. A direct SQL call of `auth_grant_account` is not held to this rule.
