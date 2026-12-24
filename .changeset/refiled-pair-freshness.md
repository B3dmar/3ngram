---
'@3ngram/db': patch
'@3ngram/server': patch
---

The forgetting pass now judges a conflict pair again when a refile changes either side's scope or project. The `threengram://memory/{id}` description now says that a cached body can show the previous scope and project for up to 24 hours after a refile.
