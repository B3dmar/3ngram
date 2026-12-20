---
'@3ngram/db': patch
'@3ngram/core': patch
---

Evidence proposal staging now locks the commitment row, and the expiry sweep locks its candidates before updating, so a commitment is no longer left expired with a pending evidence proposal (issue #713).
