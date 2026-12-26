---
'@3ngram/schema': patch
'@3ngram/server': patch
'@3ngram/sdk': patch
---

Over-cap errors: `revise` keeps the message when another field is also invalid, and the REST `detail` names the fact index and every over-cap field.
SDK `getFacts` now validates every call with the shared schema, so an empty `asOf` (or an unknown filter key) rejects with `ThreengramValidationError` instead of reading live facts.
