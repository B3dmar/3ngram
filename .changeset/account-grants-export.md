---
'@3ngram/db': minor
'@3ngram/core': minor
'@3ngram/server': minor
---

The account data export (`GET /api/v1/export`) gains `accountGrants`: the other accounts the user may authorize as a login, with the label a deployment gave each. It is an empty list on self-host. `UserDataExport` in `@3ngram/db` gains the same required field, (re-exported by `@3ngram/core`; the row type is `ExportAccountGrantRow`), so an `ExportEnricher` is unaffected but code that builds a `UserDataExport` by hand must add it.
