---
'@3ngram/schema': patch
---

Import timestamps now reject more than three fractional-second digits. A string such as `2026-01-01T00:00:00.123456Z` was silently truncated to milliseconds when it became a `Date`; it now fails validation with the same limit the fact-write path advertises. A `Date` value and strings with up to three digits are unchanged. An importer that passes microsecond timestamps must send at most three fractional digits (for example Python `isoformat(timespec='milliseconds')`).
