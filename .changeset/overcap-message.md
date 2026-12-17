---
'@3ngram/schema': patch
'@3ngram/server': patch
---

An over-cap `remember`/`revise` (`content`, or a `facts[].value`) is now refused with a message that names the field, its length after trim, the cap and the overshoot, over MCP and REST (REST carries it in `detail`). The cap and the published input schemas are unchanged (#454).
