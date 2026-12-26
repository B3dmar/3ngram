# Eval fixtures

Committed inputs for the eval harness. The blocking gate's fixtures (`golden-set.json`,
`queries.json`, `embeddings-*.json`, `floors.json`, `tool-selection*.json`,
`transport-*.json`) are described in `eval/README.md`.

## Forgetting-pass golden set (`forgetting-synthetic.json`)

The forgetting pass (`docs/concepts/forgetting-pass.mdx`, "Eval plan") is scored by
`eval/src/forgetting-eval.mjs`, which is **report-only**. The real golden set is built from
one consenting account's memories and is **private**: it lives outside this repository and is
passed with `--golden <path>` (a local copy belongs under the gitignored `eval/private/`).
`forgetting-synthetic.json` is a small invented mirror in the same schema, so CI can test the
wiring; `forgetting-synthetic-answers.json` holds the fake judge's answers for it.

Schema (version 1):

```jsonc
{
  "version": 1,
  "now": "2026-10-28T04:30:00.000Z",        // optional; the pass's clock (default: run time)
  "candidates": {                            // what the candidate query returned, verbatim
    "singles": [ForgettingMemory],           // stale singles, in query order
    "neighbours": [NewerNeighbour],          // newer memories shown beside a single, keyed by forId
    "pairs": [ConflictPair]                  // { newer, older, similarity, olderStale }
  },
  "labels": {
    "<memoryId>": {
      "slice": "stale-archive" | "conflicting-pair" | "still-valid" | "recurring-episodic",
      "expected": "archive" | "supersede" | "conflict" | "keep",
      "relatedMemoryId": "<memoryId>",        // optional; the newer side of a supersede or conflict
      "split": "dev" | "heldout"
    }
  }
}
```

`ForgettingMemory`, `NewerNeighbour` and `ConflictPair` are the `@3ngram/db` types from
`packages/db/src/forgetting-candidates.ts`, with dates as ISO strings. A pair's label sits on the
**older** memory id, because the pass records every pair verdict on the older memory. The harness
judges whatever candidates the file provides; a labelled memory that is not a candidate counts as
kept, since the pass never saw it.

The answers file maps question refs to `DecideAnswer`s. Refs are positional from the pass
(`p0, p1, ...` for pairs in array order, then `s0, s1, ...` for singles not already in a pair;
a single's neighbours are `s<i>n<j>`; a pair dropped for sharing a memory with an earlier pair does
not consume a ref), so regenerate the answers whenever the candidates change: run the pass once with
a bare `createFakeGateway()` and read `calls.decide[*].request.questions`. The harness fails when
the answers' refs do not match the refs the pass asked, since the fake would otherwise answer a
missing ref with keep at p=0.05 and ignore an extra one.

The threshold sweep is computed on the `dev` split only, without the slice the 2026-12-05
amendment below leaves out, and precision is reported per split. Judge
thresholds are selected only on the calibration fixture below; on any other file the sweep is a
diagnostic, never a selection.

## Forgetting-pass calibration fixture (`forgetting-calibration.json`)

Pre-registered by the owner decision of 2026-11-03: "Judge thresholds are selected only on the dev
split of a public synthetic fixture in the engine's eval/. Every personal item, historical or fresh,
is held-out evidence only." The enablement bar is unchanged. It is read over every personal item,
whatever its fixed split label (the private set's two `dev`-labelled items included), scored with
thresholds frozen from this fixture's dev split. Synthetic results, this fixture's included, never
count toward it, and nothing here enables the pass.

**Amended by the owner decision of 2026-12-05, after two live calibration runs with the shipped
wording (#598).** The selection sweep leaves out the `recurring-episodic` slice
(`SELECTION_EXCLUDED_SLICES`), for all three actions, because production never sends those rows to
the pass: `event` and `note` rows enter neither stale singles nor conflict pairing. Selection
therefore reads 160 of the 190 labels. That reach is the reason. What prompted it is narrower and
is one run's figure. Both runs used `jev-1.14.0` on 2026-12-04, and the rule selected nothing in
either. The first reported archive at 39 of 46 at the 0.50 cut-off and kept no per-item verdicts,
so its wrong archives are not attributed. The second kept them, privately and outside this
repository: archive 39 of 43 at 0.50, with all four wrong archives on recurring-episodic rows. This
is a change made after seeing results, and is recorded as one. What it does not change: the slice
still counts as collapses in every report, and the bar's zero-collapse condition on the private set
stands. A thresholds file selected before the amendment (version 1) is refused.

Same schema, wholly invented: a fictional software studio (projects wren, heron, sorrel, larkspur,
kestrel, studio-ops) and its lead's fictional personal life, written without reference to any
personal source. It names no real person, company or client. Every label is `dev`, and every label
sits on a judged candidate (a single, or a pair's older side). The slice mix is the eval plan's
target, so thresholds transfer:

| Slice | Labels | Candidates | Expected |
|---|---|---|---|
| stale-archive | 60 | singles: 24 decision, 16 preference, 20 fact | archive |
| conflicting-pair | 40 | pairs, similarity 0.82 to 0.92 | supersede 25, conflict 15 |
| still-valid | 60 | 45 singles, 15 near-duplicate pairs | keep |
| recurring-episodic | 30 | singles: 18 event, 12 dated note | keep (never collapse) |

Every single is stale (older than 30 days at `now`), in the candidate query's order, with up to
three newer same-type neighbours. Some neighbours are evidence, such as a project parked or a car
sold, and the rest are unrelated memories. Hard cases include near-duplicate pairs where both sides
hold, a series of episodes whose later entry reads like a correction, and old, dated items that
still hold. No memory or neighbour carries a give-away word. Supersede newers signal an update, as
real ones do; conflict newers give no sign of which side holds. The same cue words (since, from,
now, after, new and the like) also appear in other senses on conflict and keep newers, so the words
alone do not separate the pairs. Memory type identifies the episodic slice and the kind (single or
pair) separates pair labels from single labels, both by design. Within those groups,
`eval/test/forgetting-calibration.test.mjs` checks that no single feature recovers a label more than
0.15 above the majority baseline:

- structural features: length, position, age, neighbour count and similarity, with a highest gain
  of 0.109;
- cue-word lists: update words on a pair's newer side (gain 0.000) and time-bound words on a single
  (gain 0.067).

There are no blockers: they cannot be archived, so a blocker would only ever be a keep.

**Frozen in #399, before any judge run.** The harness pins both checksums
(`eval/src/forgetting-thresholds.mjs`) and the unit test recomputes them:

- file SHA-256: `7a06d172a117f614ce7f475ccc51dedeed9d1d90b7d6d8d9b2f3a82ef0e464d8`;
- label checksum: `8aaf06abc1243a575d2e8dd87de81fdcbe1d6b4495144abea8c2e87ffd70a7b0`, the SHA-256 of
  `JSON.stringify` over the labels sorted by id, each as `[id, slice, expected, relatedMemoryId or
  null, split]`.

A changed byte makes a new fixture and needs a new pre-registration.
`forgetting-calibration-fake-answers.json` is a deterministic wiring fake for CI, not judge output.
Thresholds selected with it record model `fake-judgment`, and a live run refuses them.

The two steps:

```bash
# 1. Select on the calibration fixture's dev split (refused on any other file).
node eval/src/forgetting-eval.mjs --golden eval/fixtures/forgetting-calibration.json \
  --live --select-thresholds eval/private/thresholds.json
# 2. Score the private set with those thresholds frozen (no sweep is reported).
node eval/src/forgetting-eval.mjs --golden eval/private/<golden>.json \
  --live --thresholds eval/private/thresholds.json --personal-evidence
```

The selection rule (`SELECTION_RULE`) takes, per action, the lowest swept threshold whose dev
precision reaches 0.97 for archive and supersede, or 0.80 for conflict, over at least 10 proposals.
When no threshold qualifies, it selects none, and that action proposes nothing. The 0.97 is a
deliberate margin over the 0.95 bar: a wrong archive costs more than a missed one, and selecting at
the bar leaves no held-out margin.

Step 2 refuses a thresholds file that does not match what step 1 writes for the pinned fixture:

- the file version (3 since `#600`, 2 since the amendment);
- the fixture hash and the label checksum;
- the core criteria digest (`source.criteriaSha256`);
- the excluded slices;
- the rule;
- a threshold that is null or on the swept grid;
- the run's model.

That is a guard against applying the wrong file by accident, not proof of where a file came from:
a hand-written file with the same fields passes. A threshold flag given without a path is an
error, never a silent fallback.

A frozen run reports the bar's inputs over every item together, whatever its split label, beside
the per-split breakdown. These are archive precision with its proposal count, and recurring-episodic
collapses. Each condition prints `met` or `not met`, judged on the unrounded ratio of the counts
rather than the rounded precision. The overall verdict requires `--personal-evidence`: the caller
asserts that this is personal corpus evidence, never synthetic data or an edited synthetic copy.
This flag requires frozen scoring on a non-calibration set. It is an assertion, not origin
verification, and does not modify the golden file or its pinned checksums. Without it, the CLI
prints `not evaluated` and the version 2 JSON report records `barEvidence.met.overall: null` and
`barEvidence.provenance: "unasserted"`. With it, provenance is `"personal-asserted"` and the overall
verdict is a boolean. These fields replace version 1's inferred `synthetic` field. The verdict
remains report-only and enables nothing. The `pass` line still
uses the pass's built-in thresholds, and says so. `verdicts`, every split and the bar evidence use
the frozen ones.

## Forgetting quiet-project fixture (`forgetting-quiet-project.json`)

The quiet-project rule (issue #606) is **measured in the eval only**. It is not in the shipped
pass, whose candidate query, thresholds, judge state and criteria are unchanged. The rule
(`eval/src/forgetting-quiet-project.mjs`):

1. A candidate is a stale single (freshness older than 30 days) of type decision, preference or
   fact, filed under a project that has had no write for N = 120 days at the file's `now`. A row
   without a project, a blocker, an event or a note is never a candidate.
2. A project's last write is the newest `recorded_at` among the memories filed under it, of any
   type and status. `updated_at` is not used: archive, move and reaffirm stamp it.
3. N was fixed at 120 beforehand. Invented dates carry no information about real projects, so
   the fixture does not select it.
4. The judge is asked exactly what the pass asks today: the same state, the same criteria and no
   project last write. A `keep` at or above the veto removes the candidate.
5. A candidate the judge calls superseded by a shown neighbour is never an archive proposal; it
   belongs to the supersede path.
6. Every other candidate is an archive proposal, one per memory, for review.

The harness sends only step-1 candidates to the judge, as the rule's candidate query would.

Schema: the version 1 golden schema above, plus `projectLastWriteAt` on every single (an ISO date,
the same for every memory of a project and never before its own `recordedAt`; `null` without a
project). The file must set `now`, `pairs` must be empty, and labels use these slices:

| Slice | Labels | Rule candidate | Expected |
|---|---|---|---|
| `quiet-finished` | 70 (28 decision, 18 preference, 24 fact) | yes | archive |
| `quiet-still-valid` | 50, of which 25 in the standing projects | yes | keep |
| `quiet-superseded` | 20, each with its replacing neighbour as `relatedMemoryId` | yes | supersede, never an archive proposal |
| `active-project` | 30, of which 10 in projects quiet 100 to 119 days | no | keep: never proposed |
| `no-project` | 15 | no | keep: never proposed |
| `recurring-episodic` | 20 (event, dated note) in quiet projects | no | keep: never proposed |

Wholly invented: a fictional three-person product studio and its lead's fictional personal life,
written without reference to any personal source. It names no real person, company or client.
The 205 labels are all `dev`. Eleven quiet projects hold the 140 candidates, none more than 15:
eight finished ones (tern, plover, dunlin, avocet, curlew, godwit, sanderling, whimbrel) and three
standing projects that are quiet but alive (bookkeeping, allotment, harbour-boat). Four projects
are active (redshank, knot, and turnstone and stint, quiet about 104 and 117 days). Every quiet
project mixes all three labels, so a project's quiet days recover little (see below). Keeps are over-represented against the design
set on purpose, so the veto has something to be selected on.

Candidates have zero to three newer same-type neighbours: the replacing memory for a
`quiet-superseded` row, a project's closing note, or unrelated memories. Three keeps were reviewed
after their project went quiet, so their freshness is later than the project's last write, as step
2 expects. `eval/test/forgetting-quiet-project-fixture.test.mjs` checks that, within the
candidates, no single feature recovers a label more than 0.15 above the majority baseline (each
label against the rest, and archive against keep): length, position, age, neighbour count and
similarity (highest gain 0.079), the project's quiet days (0.064), and the calibration test's
cue-word lists, time-bound words on the single (0.000) and update words on its neighbours (0.086).
No memory or neighbour carries a give-away word.

**Frozen before any judge run.** The harness pins both checksums and the unit test recomputes them:

- file SHA-256: `458c31484bfaa9284ce2eb2004197b158e952db0f3a96c36dee3f175afd27c8c`;
- label checksum: `c6604a6dc00738543008f77f048b0db714781e19f9aa23ddd79f4e35e35f1125`, computed as for
  the calibration fixture.

`forgetting-quiet-project-fake-answers.json` is a deterministic wiring fake for CI, not judge
output. A veto selected with it records model `fake-judgment`, and a live run refuses it.

The rule takes `--rule quiet-project`. Selection and a frozen run:

```bash
# 1. Select the veto on the pinned fixture (refused on any other file). The first complete live
#    run selects; the file is never overwritten.
node eval/src/forgetting-eval.mjs --golden eval/fixtures/forgetting-quiet-project.json \
  --rule quiet-project --live --select-thresholds eval/private/quiet-project-thresholds.json
# 1b. A second run, for run-to-run variance only: the same, without --select-thresholds.
node eval/src/forgetting-eval.mjs --golden eval/fixtures/forgetting-quiet-project.json \
  --rule quiet-project --live
# 2. Score a frozen, labelled capture with that veto (no sweep is reported).
node eval/src/forgetting-eval.mjs --golden eval/private/<capture>.json --rule quiet-project \
  --live --thresholds eval/private/quiet-project-thresholds.json --personal-evidence
```

The selection rule (`VETO_SELECTION`) takes the **highest** veto on the grid 0.50 to 0.95 (steps of
0.05) at which archive precision on the fixture reaches 0.97 over at least 10 proposals, judged on
the unrounded ratio. A higher veto removes fewer candidates, so the highest qualifying value gives
the most proposals. When none qualifies, the selection records `null` and the rule proposes
nothing. Both runs print the counts per grid value, with precision to four places and whether
each value qualifies, so 32/33 = 0.9697 reads as the miss it is, not as 0.970. A run that left a
candidate unjudged cannot select.

The selection file records the rule, N, the grid value chosen (or none), the fixture hash, the
label checksum, the judge model, the sweep, and a digest of the question text the judge was asked:
each question's instructions with its set of choices and criteria, positional refs normalised
(#600), kept as one digest per distinct question shape with one digest over them. The pass asks
two shapes, with neighbours and without, and the fixture asks both. Step 2 refuses a selection
file whose version, rule, N, selection rule, fixture hash, label checksum or model does not match,
a veto off the grid, and the calibration step's thresholds file. It also refuses a run that asked
a question of any shape the selection run did not, so changed wording or a dropped choice fails;
a capture whose candidates have no neighbours still scores. A run answered by more than one model,
and a file that repeats a memory, are refused. As with the calibration step, that is a guard against applying the wrong file by
accident, not proof of where a file came from. Any file other than the pinned fixture is scored
only with `--thresholds`, so no sweep is ever printed for a capture.

A frozen run reports, over every item together: archive proposals, how many are correct, precision,
recurring-episodic collapses, `met` or `not met` for each bar condition (judged on the unrounded
ratio), and proposals per project under anonymous keys (`project-1` has the most) with the largest
project's share. The overall verdict requires `--personal-evidence`, which is refused on the pinned
fixture. The report and the out file carry counts, hashes and scores only: no topic, content,
project name or per-item verdict.
