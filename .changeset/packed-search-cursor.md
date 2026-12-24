---
'@3ngram/server': patch
---

**Smaller search cursor** (issue #453). The relevance `nextCursor` returned by the MCP `search` tool and `POST /api/v1/dashboard/search` is now a packed binary token: about 1,600 characters for a 50-entry pool instead of about 4,000, with the same ids and scores. Cursors issued before the upgrade still page. A server older than this release rejects a new cursor as invalid input, so after a rollback start the search again without it.
