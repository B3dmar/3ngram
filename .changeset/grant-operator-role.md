---
'@3ngram/db': minor
---

**Breaking for deployments that grant accounts.** The runtime role can no longer execute `auth_grant_account` or `auth_withdraw_account`, so `grantAccount` and `withdrawAccount` fail on the runtime connection (issue #653). `provision-roles.sql` grants both to a new role, `app_operator` (no login, no password, no table access), and revokes them from the runtime role. Run those two calls from a separate operator process whose `DATABASE_URL` logs in as a member of `app_operator`. Creating the role needs `CREATEROLE`; without it, provisioning still revokes and skips the role. Migration `0063` also moves the verified-email refusal into `auth_grant_account`. A deployment that grants no accounts, self-host included, needs no action.
