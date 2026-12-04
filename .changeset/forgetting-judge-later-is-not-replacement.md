---
'@3ngram/core': patch
'@3ngram/schema': patch
---

The forgetting pass no longer asks its judge to treat a later date as replacement. A supersede now needs the newer memory to show what changed; two memories that only differ are a conflict, whichever was recorded last. On the calibration fixture the earlier wording had the judge answer supersede on every pair, conflicts included (#598). The pass stays default-off, and thresholds must be selected again under the new wording.
