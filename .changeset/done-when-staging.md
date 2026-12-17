---
"@3ngram/schema": minor
"@3ngram/db": minor
"@3ngram/core": minor
"@3ngram/server": minor
---

Add `POST /api/v1/resolution-proposals/evidence`, which stages a resolution proposal from a commitment's `doneWhen` evidence (issue #662). The server refuses unless the commitment is open or waiting, its `doneWhen` equals the reference, the state is the reference kind's done state (a PR merged, an issue completed, a memory resolved) and the observation is at most five minutes ahead of the server clock. A memory reference is read by the server, which ignores the claimed state: a resolved commitment or a blocker that `resolve` archived is done, and a superseded memory is refused with its successor's id. A pending proposal of either source is returned instead of staging another, and a decided (commitment, reference, state) is never staged again. The owner accepts or rejects the proposal in `review_proposals`; nothing resolves automatically.
