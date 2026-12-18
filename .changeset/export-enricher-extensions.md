---
'@3ngram/server': patch
'@3ngram/db': patch
---

`GET /api/v1/export` now returns the rows a deployment's export hook adds. They were merged into the archive and then dropped by the route, which copies known fields only. They appear under a new `extensions` key, one entry per name the hook returned, so a hook key can never replace an engine field. The key is absent when no hook is injected, and the OpenAPI schema describes it as an open object. `readUserDataExport` now returns the hook's result as `extensions` instead of merging it into the top level.
