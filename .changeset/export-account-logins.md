---
'@3ngram/core': minor
'@3ngram/db': minor
'@3ngram/server': minor
---

The account data export (`GET /api/v1/export`) gains `accountLogins`: the other logins that may authorize the user's account, each as `loginUserId` and the grant's `label` (issue #653). It is an empty list on self-host. `accountGrants` is unchanged. `UserDataExport` in `@3ngram/db`, also re-exported by `@3ngram/core`, gains the same required field, so code that builds one by hand must add it. Existing grant labels become visible to the account owner, so review stored labels before upgrading. Upgrading runs migration `0062` and then `provision-roles.sql`; until both have run the export fails.
