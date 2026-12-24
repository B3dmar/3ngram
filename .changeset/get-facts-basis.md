---
'@3ngram/schema': minor
'@3ngram/db': minor
'@3ngram/core': minor
'@3ngram/server': minor
'@3ngram/sdk': minor
'3ngram': minor
---

**`get_facts` returns `basis` and `memoryId`** (issue #437). Over MCP and `GET /api/v1/facts`, every fact now carries `basis` (`stated`, `observed`, `inferred`, or `null` for unknown) and the `memoryId` of the memory that asserted it. Ordering, filters and inputs are unchanged.

The output is `factsToolOutputV2Schema`; the shipped `factsToolOutputSchema` is unchanged and, being strict, does not accept the new fields. The SDK's `getFacts` returns `FactsToolOutputV2` and does not parse responses, so an older SDK keeps working. `3ngram facts` prints the basis and the memory id.
