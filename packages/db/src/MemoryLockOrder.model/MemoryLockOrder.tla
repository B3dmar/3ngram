\* SPDX-License-Identifier: Apache-2.0
---- MODULE MemoryLockOrder ----
EXTENDS Naturals, FiniteSets

CONSTANTS
  Memories,
  Commitments,
  Actors,
  ExpectedEpoch

VARIABLES
  pc,
  mLocks,
  cLocks,
  acctLock,
  attachLock,
  activationEpoch,
  erased,
  closerCommitted,
  closerCommitEpoch,
  sweepHasOverdue

vars == <<
  pc, mLocks, cLocks, acctLock, attachLock,
  activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue
>>

M1 == "M1"
M2 == "M2"
C1 == "C1"
C2 == "C2"

CommitmentMemory(c) == IF c = C1 THEN M1 ELSE M2

LockModes == {"KEY_SHARE", "SHARE", "NO_KEY_UPDATE", "UPDATE"}

Conflicts(m1, m2) ==
  \/ (m1 = "KEY_SHARE" /\ m2 = "UPDATE")
  \/ (m1 = "SHARE" /\ m2 \in {"NO_KEY_UPDATE", "UPDATE"})
  \/ (m1 = "NO_KEY_UPDATE" /\ m2 \in {"SHARE", "NO_KEY_UPDATE", "UPDATE"})
  \/ (m1 = "UPDATE" /\ m2 \in LockModes)

ModeRank(m) ==
  CASE m = "NONE" -> 0
    [] m = "KEY_SHARE" -> 1
    [] m = "SHARE" -> 2
    [] m = "NO_KEY_UPDATE" -> 3
    [] m = "UPDATE" -> 4

Stronger(m1, m2) == IF ModeRank(m1) >= ModeRank(m2) THEN m1 ELSE m2

CanAcquireRow(locks, a, r, mode) ==
  \A b \in Actors \ {a} :
    locks[r][b] = "NONE" \/ ~Conflicts(mode, locks[r][b])

CanAcquireAcct(a, mode) ==
  \A b \in Actors \ {a} :
    acctLock[b] = "NONE" \/ (mode = "SHARED" /\ acctLock[b] = "SHARED")

CanAcquireAttach(a) ==
  \A b \in Actors \ {a} : attachLock[b] = "NONE"

ReleaseAll(a) ==
  /\ mLocks' = [m \in Memories |-> [mLocks[m] EXCEPT ![a] = "NONE"]]
  /\ cLocks' = [c \in Commitments |-> [cLocks[c] EXCEPT ![a] = "NONE"]]
  /\ acctLock' = [acctLock EXCEPT ![a] = "NONE"]
  /\ attachLock' = [attachLock EXCEPT ![a] = "NONE"]

\* =========================================================================
\* Actor 1: SweepCommitments (packages/db/src/commitments.ts)
\*   Leg 1 (overdue): unlocked candidates -> memories (ordered by id) KEY SHARE
\*     -> commitments (ordered by id) FOR UPDATE -> UPDATE -> memory_events FK
\*   Leg 2 (surfaced): UPDATE commitments (no memories lock needed)
\* =========================================================================
SweepCandidatesEmpty ==
  /\ "sweep" \in Actors
  /\ pc["sweep"] = "start"
  /\ sweepHasOverdue' = FALSE
  /\ pc' = [pc EXCEPT !["sweep"] = "surfaced"]
  /\ UNCHANGED <<mLocks, cLocks, acctLock, attachLock, activationEpoch, erased, closerCommitted, closerCommitEpoch>>

\* src: commitments.ts: .select({ id: commitments.id, memoryId: commitments.memoryId })
SweepCandidatesFound ==
  /\ "sweep" \in Actors
  /\ pc["sweep"] = "start"
  /\ sweepHasOverdue' = TRUE
  /\ pc' = [pc EXCEPT !["sweep"] = "lock_m1"]
  /\ UNCHANGED <<mLocks, cLocks, acctLock, attachLock, activationEpoch, erased, closerCommitted, closerCommitEpoch>>

\* src: commitments.ts: .where(and(eq(memories.userId, userId), inArray(memories.id, memoryIds)))
SweepLockM1 ==
  /\ "sweep" \in Actors
  /\ pc["sweep"] = "lock_m1"
  /\ CanAcquireRow(mLocks, "sweep", M1, "KEY_SHARE")
  /\ mLocks' = [mLocks EXCEPT ![M1]["sweep"] = Stronger(@, "KEY_SHARE")]
  /\ pc' = [pc EXCEPT !["sweep"] = "lock_m2"]
  /\ UNCHANGED <<cLocks, acctLock, attachLock, activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

SweepLockM2 ==
  /\ "sweep" \in Actors
  /\ pc["sweep"] = "lock_m2"
  /\ CanAcquireRow(mLocks, "sweep", M2, "KEY_SHARE")
  /\ mLocks' = [mLocks EXCEPT ![M2]["sweep"] = Stronger(@, "KEY_SHARE")]
  /\ pc' = [pc EXCEPT !["sweep"] = "lock_c1"]
  /\ UNCHANGED <<cLocks, acctLock, attachLock, activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

\* src: commitments.ts: inArray(commitments.id, candidateIds),
SweepLockC1 ==
  /\ "sweep" \in Actors
  /\ pc["sweep"] = "lock_c1"
  /\ CanAcquireRow(cLocks, "sweep", C1, "UPDATE")
  /\ cLocks' = [cLocks EXCEPT ![C1]["sweep"] = Stronger(@, "UPDATE")]
  /\ pc' = [pc EXCEPT !["sweep"] = "lock_c2"]
  /\ UNCHANGED <<mLocks, acctLock, attachLock, activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

SweepLockC2 ==
  /\ "sweep" \in Actors
  /\ pc["sweep"] = "lock_c2"
  /\ CanAcquireRow(cLocks, "sweep", C2, "UPDATE")
  /\ cLocks' = [cLocks EXCEPT ![C2]["sweep"] = Stronger(@, "UPDATE")]
  /\ pc' = [pc EXCEPT !["sweep"] = "fk_events"]
  /\ UNCHANGED <<mLocks, acctLock, attachLock, activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

\* src: commitments.ts: actorKind: 'worker',
SweepInsertEvents ==
  /\ "sweep" \in Actors
  /\ pc["sweep"] = "fk_events"
  /\ CanAcquireRow(mLocks, "sweep", M1, "KEY_SHARE")
  /\ CanAcquireRow(mLocks, "sweep", M2, "KEY_SHARE")
  /\ mLocks' = [mLocks EXCEPT ![M1]["sweep"] = Stronger(@, "KEY_SHARE"), ![M2]["sweep"] = Stronger(@, "KEY_SHARE")]
  /\ pc' = [pc EXCEPT !["sweep"] = "surfaced"]
  /\ UNCHANGED <<cLocks, acctLock, attachLock, activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

SweepSurfaced ==
  /\ "sweep" \in Actors
  /\ pc["sweep"] = "surfaced"
  /\ CanAcquireRow(cLocks, "sweep", C1, "NO_KEY_UPDATE")
  /\ cLocks' = [cLocks EXCEPT ![C1]["sweep"] = Stronger(@, "NO_KEY_UPDATE")]
  /\ pc' = [pc EXCEPT !["sweep"] = "commit"]
  /\ UNCHANGED <<mLocks, acctLock, attachLock, activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

SweepCommit ==
  /\ "sweep" \in Actors
  /\ pc["sweep"] = "commit"
  /\ ReleaseAll("sweep")
  /\ pc' = [pc EXCEPT !["sweep"] = "done"]
  /\ UNCHANGED <<activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

\* =========================================================================
\* Actor 2: TransitionCommitment normal path (packages/db/src/commitments.ts)
\*   resolveSessionProvenance (optional attach lock) -> memories[M1] KEY_SHARE
\*   -> UPDATE commitments[C1] (NO_KEY_UPDATE) -> memory_events FK (KEY_SHARE)
\* =========================================================================
\* src: commitments.ts: runId = await resolveSessionProvenance(tx, input.userId, {
TransNormAttach ==
  /\ "transNormal" \in Actors
  /\ pc["transNormal"] = "start"
  /\ CanAcquireAttach("transNormal")
  /\ attachLock' = [attachLock EXCEPT !["transNormal"] = "EXCLUSIVE"]
  /\ pc' = [pc EXCEPT !["transNormal"] = "lock_m1"]
  /\ UNCHANGED <<mLocks, cLocks, acctLock, activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

TransNormSkipAttach ==
  /\ "transNormal" \in Actors
  /\ pc["transNormal"] = "start"
  /\ pc' = [pc EXCEPT !["transNormal"] = "lock_m1"]
  /\ UNCHANGED <<mLocks, cLocks, acctLock, attachLock, activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

\* src: commitments.ts: .where(and(eq(memories.userId, input.userId), eq(memories.id, existing.memoryId)))
TransNormLockM1 ==
  /\ "transNormal" \in Actors
  /\ pc["transNormal"] = "lock_m1"
  /\ CanAcquireRow(mLocks, "transNormal", M1, "KEY_SHARE")
  /\ mLocks' = [mLocks EXCEPT ![M1]["transNormal"] = Stronger(@, "KEY_SHARE")]
  /\ pc' = [pc EXCEPT !["transNormal"] = "upd_c1"]
  /\ UNCHANGED <<cLocks, acctLock, attachLock, activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

TransNormUpdC1 ==
  /\ "transNormal" \in Actors
  /\ pc["transNormal"] = "upd_c1"
  /\ CanAcquireRow(cLocks, "transNormal", C1, "NO_KEY_UPDATE")
  /\ cLocks' = [cLocks EXCEPT ![C1]["transNormal"] = Stronger(@, "NO_KEY_UPDATE")]
  /\ pc' = [pc EXCEPT !["transNormal"] = "fk_m1"]
  /\ UNCHANGED <<mLocks, acctLock, attachLock, activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

TransNormFkM1 ==
  /\ "transNormal" \in Actors
  /\ pc["transNormal"] = "fk_m1"
  /\ CanAcquireRow(mLocks, "transNormal", M1, "KEY_SHARE")
  /\ mLocks' = [mLocks EXCEPT ![M1]["transNormal"] = Stronger(@, "KEY_SHARE")]
  /\ pc' = [pc EXCEPT !["transNormal"] = "commit"]
  /\ UNCHANGED <<cLocks, acctLock, attachLock, activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

TransNormCommit ==
  /\ "transNormal" \in Actors
  /\ pc["transNormal"] = "commit"
  /\ ReleaseAll("transNormal")
  /\ pc' = [pc EXCEPT !["transNormal"] = "done"]
  /\ UNCHANGED <<activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

\* =========================================================================
\* Actor 3: TransitionCommitment stamped closer path (packages/db/src/commitments.ts)
\*   memories[M1] KEY_SHARE -> commitments[C1] FOR UPDATE
\*   -> fresh epoch check -> UPDATE commitments[C1] -> memory_events FK
\* =========================================================================
TransStampLockM1 ==
  /\ "transStamped" \in Actors
  /\ pc["transStamped"] = "start"
  /\ CanAcquireRow(mLocks, "transStamped", M1, "KEY_SHARE")
  /\ mLocks' = [mLocks EXCEPT ![M1]["transStamped"] = Stronger(@, "KEY_SHARE")]
  /\ pc' = [pc EXCEPT !["transStamped"] = "lock_c1"]
  /\ UNCHANGED <<cLocks, acctLock, attachLock, activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

\* src: commitments.ts: const [lockedCommitment] = await tx
TransStampLockC1 ==
  /\ "transStamped" \in Actors
  /\ pc["transStamped"] = "lock_c1"
  /\ CanAcquireRow(cLocks, "transStamped", C1, "UPDATE")
  /\ cLocks' = [cLocks EXCEPT ![C1]["transStamped"] = Stronger(@, "UPDATE")]
  /\ pc' = [pc EXCEPT !["transStamped"] = "check_epoch"]
  /\ UNCHANGED <<mLocks, acctLock, attachLock, activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

\* src: commitments.ts: if (session === undefined || session.activationEpoch !== stampedEpoch) {
TransStampEpochFenced ==
  /\ "transStamped" \in Actors
  /\ pc["transStamped"] = "check_epoch"
  /\ activationEpoch # ExpectedEpoch
  /\ ReleaseAll("transStamped")
  /\ pc' = [pc EXCEPT !["transStamped"] = "done"]
  /\ UNCHANGED <<activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

TransStampEpochPass ==
  /\ "transStamped" \in Actors
  /\ pc["transStamped"] = "check_epoch"
  /\ activationEpoch = ExpectedEpoch
  /\ pc' = [pc EXCEPT !["transStamped"] = "write_update"]
  /\ UNCHANGED <<mLocks, cLocks, acctLock, attachLock, activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

TransStampWriteUpdate ==
  /\ "transStamped" \in Actors
  /\ pc["transStamped"] = "write_update"
  /\ CanAcquireRow(cLocks, "transStamped", C1, "NO_KEY_UPDATE")
  /\ cLocks' = [cLocks EXCEPT ![C1]["transStamped"] = Stronger(@, "NO_KEY_UPDATE")]
  /\ pc' = [pc EXCEPT !["transStamped"] = "write_event"]
  /\ UNCHANGED <<mLocks, acctLock, attachLock, activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

TransStampWriteEvent ==
  /\ "transStamped" \in Actors
  /\ pc["transStamped"] = "write_event"
  /\ CanAcquireRow(mLocks, "transStamped", M1, "KEY_SHARE")
  /\ mLocks' = [mLocks EXCEPT ![M1]["transStamped"] = Stronger(@, "KEY_SHARE")]
  /\ closerCommitted' = TRUE
  /\ closerCommitEpoch' = activationEpoch
  /\ pc' = [pc EXCEPT !["transStamped"] = "commit"]
  /\ UNCHANGED <<cLocks, acctLock, attachLock, activationEpoch, erased, sweepHasOverdue>>

TransStampCommit ==
  /\ "transStamped" \in Actors
  /\ pc["transStamped"] = "commit"
  /\ ReleaseAll("transStamped")
  /\ pc' = [pc EXCEPT !["transStamped"] = "done"]
  /\ UNCHANGED <<activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

\* =========================================================================
\* Actor 4: MaterializeEdge (packages/db/src/proposals-apply.ts)
\*   account_lifecycle SHARED -> memories {M1, M2} in id order FOR UPDATE
\*   -> commitments[C1] NO_KEY_UPDATE
\* =========================================================================
\* src: proposals-apply.ts: await guardSessionMutation(tx, userId)
MatGuard ==
  /\ "materialize" \in Actors
  /\ pc["materialize"] = "start"
  /\ CanAcquireAcct("materialize", "SHARED")
  /\ acctLock' = [acctLock EXCEPT !["materialize"] = "SHARED"]
  /\ pc' = [pc EXCEPT !["materialize"] = "lock_m1"]
  /\ UNCHANGED <<mLocks, cLocks, attachLock, activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

\* src: proposals-apply.ts: .where(and(eq(memories.userId, userId), inArray(memories.id, [open.fromId, open.toId])))
MatLockM1 ==
  /\ "materialize" \in Actors
  /\ pc["materialize"] = "lock_m1"
  /\ CanAcquireRow(mLocks, "materialize", M1, "UPDATE")
  /\ mLocks' = [mLocks EXCEPT ![M1]["materialize"] = Stronger(@, "UPDATE")]
  /\ pc' = [pc EXCEPT !["materialize"] = "lock_m2"]
  /\ UNCHANGED <<cLocks, acctLock, attachLock, activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

MatLockM2 ==
  /\ "materialize" \in Actors
  /\ pc["materialize"] = "lock_m2"
  /\ CanAcquireRow(mLocks, "materialize", M2, "UPDATE")
  /\ mLocks' = [mLocks EXCEPT ![M2]["materialize"] = Stronger(@, "UPDATE")]
  /\ pc' = [pc EXCEPT !["materialize"] = "upd_c1"]
  /\ UNCHANGED <<cLocks, acctLock, attachLock, activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

\* src: proposals-apply.ts: eq(commitments.id, obligation.id),
MatUpdC1 ==
  /\ "materialize" \in Actors
  /\ pc["materialize"] = "upd_c1"
  /\ CanAcquireRow(cLocks, "materialize", C1, "NO_KEY_UPDATE")
  /\ cLocks' = [cLocks EXCEPT ![C1]["materialize"] = Stronger(@, "NO_KEY_UPDATE")]
  /\ pc' = [pc EXCEPT !["materialize"] = "commit"]
  /\ UNCHANGED <<mLocks, acctLock, attachLock, activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

MatCommit ==
  /\ "materialize" \in Actors
  /\ pc["materialize"] = "commit"
  /\ ReleaseAll("materialize")
  /\ pc' = [pc EXCEPT !["materialize"] = "done"]
  /\ UNCHANGED <<activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

\* =========================================================================
\* Actor 5: ArchiveMemory (packages/db/src/memory-disposition.ts)
\*   account_lifecycle SHARED -> optional agent_session_attach
\*   -> memories[M1] FOR UPDATE -> commitments[C1] FOR SHARE -> memory_events FK
\* =========================================================================
\* src: memory-disposition.ts: await guardSessionMutation(tx, userId)
ArchGuard ==
  /\ "archive" \in Actors
  /\ pc["archive"] = "start"
  /\ CanAcquireAcct("archive", "SHARED")
  /\ acctLock' = [acctLock EXCEPT !["archive"] = "SHARED"]
  /\ pc' = [pc EXCEPT !["archive"] = "attach"]
  /\ UNCHANGED <<mLocks, cLocks, attachLock, activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

ArchAttach ==
  /\ "archive" \in Actors
  /\ pc["archive"] = "attach"
  /\ CanAcquireAttach("archive")
  /\ attachLock' = [attachLock EXCEPT !["archive"] = "EXCLUSIVE"]
  /\ pc' = [pc EXCEPT !["archive"] = "lock_m1"]
  /\ UNCHANGED <<mLocks, cLocks, acctLock, activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

ArchSkipAttach ==
  /\ "archive" \in Actors
  /\ pc["archive"] = "attach"
  /\ pc' = [pc EXCEPT !["archive"] = "lock_m1"]
  /\ UNCHANGED <<mLocks, cLocks, acctLock, attachLock, activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

ArchLockM1 ==
  /\ "archive" \in Actors
  /\ pc["archive"] = "lock_m1"
  /\ CanAcquireRow(mLocks, "archive", M1, "UPDATE")
  /\ mLocks' = [mLocks EXCEPT ![M1]["archive"] = Stronger(@, "UPDATE")]
  /\ pc' = [pc EXCEPT !["archive"] = "lock_c1"]
  /\ UNCHANGED <<cLocks, acctLock, attachLock, activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

\* src: memory-disposition.ts: const [commitment] = locked ? await query.for('share') : await query
ArchLockC1 ==
  /\ "archive" \in Actors
  /\ pc["archive"] = "lock_c1"
  /\ CanAcquireRow(cLocks, "archive", C1, "SHARE")
  /\ cLocks' = [cLocks EXCEPT ![C1]["archive"] = Stronger(@, "SHARE")]
  /\ pc' = [pc EXCEPT !["archive"] = "fk_m1"]
  /\ UNCHANGED <<mLocks, acctLock, attachLock, activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

ArchFkM1 ==
  /\ "archive" \in Actors
  /\ pc["archive"] = "fk_m1"
  /\ CanAcquireRow(mLocks, "archive", M1, "KEY_SHARE")
  /\ mLocks' = [mLocks EXCEPT ![M1]["archive"] = Stronger(@, "KEY_SHARE")]
  /\ pc' = [pc EXCEPT !["archive"] = "commit"]
  /\ UNCHANGED <<cLocks, acctLock, attachLock, activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

ArchCommit ==
  /\ "archive" \in Actors
  /\ pc["archive"] = "commit"
  /\ ReleaseAll("archive")
  /\ pc' = [pc EXCEPT !["archive"] = "done"]
  /\ UNCHANGED <<activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

\* =========================================================================
\* Actor 6: StageEvidence (packages/db/src/evidence-proposals.ts)
\*   account_lifecycle SHARED -> memories[M1] KEY_SHARE -> commitments[C1] UPDATE
\* =========================================================================
\* src: evidence-proposals.ts: await guardSessionMutation(tx, userId)
EvGuard ==
  /\ "stageEvidence" \in Actors
  /\ pc["stageEvidence"] = "start"
  /\ CanAcquireAcct("stageEvidence", "SHARED")
  /\ acctLock' = [acctLock EXCEPT !["stageEvidence"] = "SHARED"]
  /\ pc' = [pc EXCEPT !["stageEvidence"] = "lock_m1"]
  /\ UNCHANGED <<mLocks, cLocks, attachLock, activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

\* src: evidence-proposals.ts: .where(and(eq(memories.userId, userId), eq(memories.id, memoryId)))
EvLockM1 ==
  /\ "stageEvidence" \in Actors
  /\ pc["stageEvidence"] = "lock_m1"
  /\ CanAcquireRow(mLocks, "stageEvidence", M1, "KEY_SHARE")
  /\ mLocks' = [mLocks EXCEPT ![M1]["stageEvidence"] = Stronger(@, "KEY_SHARE")]
  /\ pc' = [pc EXCEPT !["stageEvidence"] = "lock_c1"]
  /\ UNCHANGED <<cLocks, acctLock, attachLock, activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

\* src: evidence-proposals.ts: .select({ status: commitments.status, doneWhen: commitments.doneWhen })
EvLockC1 ==
  /\ "stageEvidence" \in Actors
  /\ pc["stageEvidence"] = "lock_c1"
  /\ CanAcquireRow(cLocks, "stageEvidence", C1, "UPDATE")
  /\ cLocks' = [cLocks EXCEPT ![C1]["stageEvidence"] = Stronger(@, "UPDATE")]
  /\ pc' = [pc EXCEPT !["stageEvidence"] = "commit"]
  /\ UNCHANGED <<mLocks, acctLock, attachLock, activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

EvCommit ==
  /\ "stageEvidence" \in Actors
  /\ pc["stageEvidence"] = "commit"
  /\ ReleaseAll("stageEvidence")
  /\ pc' = [pc EXCEPT !["stageEvidence"] = "done"]
  /\ UNCHANGED <<activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

\* =========================================================================
\* Actor 7: EraseAccount (packages/db/src/account-delete.ts)
\*   account_lifecycle EXCLUSIVE -> memories {M1, M2} NO_KEY_UPDATE
\*   -> commitments {C1, C2} NO_KEY_UPDATE -> agent_sessions epoch bump
\*
\*   MODELING ASSUMPTIONS (documented boundaries, not proven by this spec):
\*   1. EraseAccount models memories (M1 -> M2) and commitments (C1 -> C2) in
\*      canonical id order; account-delete.ts issues unordered bulk UPDATEs
\*      over a tenant's rows (modifying account-delete.ts is out of scope).
\*   2. CommitmentMemory(c) is fixed in this model; runtime carry transfers
\*      (M1 -> M2) are guarded in commitments.ts by pinning memory_id in the
\*      commitment lock/UPDATE predicate and retrying the tx on transfer.
\* =========================================================================
\* src: account-delete.ts: await lockAccountLifecycle(tx, userId)
EraseLockAcct ==
  /\ "erase" \in Actors
  /\ pc["erase"] = "start"
  /\ CanAcquireAcct("erase", "EXCLUSIVE")
  /\ acctLock' = [acctLock EXCEPT !["erase"] = "EXCLUSIVE"]
  /\ pc' = [pc EXCEPT !["erase"] = "upd_m1"]
  /\ UNCHANGED <<mLocks, cLocks, attachLock, activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

\* src: account-delete.ts: .set({ content: ERASED_PII, topic: ERASED_PII, tags: [], updatedAt: now })
EraseUpdM1 ==
  /\ "erase" \in Actors
  /\ pc["erase"] = "upd_m1"
  /\ CanAcquireRow(mLocks, "erase", M1, "NO_KEY_UPDATE")
  /\ mLocks' = [mLocks EXCEPT ![M1]["erase"] = Stronger(@, "NO_KEY_UPDATE")]
  /\ pc' = [pc EXCEPT !["erase"] = "upd_m2"]
  /\ UNCHANGED <<cLocks, acctLock, attachLock, activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

EraseUpdM2 ==
  /\ "erase" \in Actors
  /\ pc["erase"] = "upd_m2"
  /\ CanAcquireRow(mLocks, "erase", M2, "NO_KEY_UPDATE")
  /\ mLocks' = [mLocks EXCEPT ![M2]["erase"] = Stronger(@, "NO_KEY_UPDATE")]
  /\ pc' = [pc EXCEPT !["erase"] = "upd_c1"]
  /\ UNCHANGED <<cLocks, acctLock, attachLock, activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

\* src: account-delete.ts: .set({ owner: null, lastResolutionReason: null, doneWhen: null, updatedAt: now })
EraseUpdC1 ==
  /\ "erase" \in Actors
  /\ pc["erase"] = "upd_c1"
  /\ CanAcquireRow(cLocks, "erase", C1, "NO_KEY_UPDATE")
  /\ cLocks' = [cLocks EXCEPT ![C1]["erase"] = Stronger(@, "NO_KEY_UPDATE")]
  /\ pc' = [pc EXCEPT !["erase"] = "upd_c2"]
  /\ UNCHANGED <<mLocks, acctLock, attachLock, activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

EraseUpdC2 ==
  /\ "erase" \in Actors
  /\ pc["erase"] = "upd_c2"
  /\ CanAcquireRow(cLocks, "erase", C2, "NO_KEY_UPDATE")
  /\ cLocks' = [cLocks EXCEPT ![C2]["erase"] = Stronger(@, "NO_KEY_UPDATE")]
  /\ pc' = [pc EXCEPT !["erase"] = "bump_epoch"]
  /\ UNCHANGED <<mLocks, acctLock, attachLock, activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

\* src: account-delete.ts: activationEpoch: sql`${agentSessions.activationEpoch} + 1`,
EraseBumpEpoch ==
  /\ "erase" \in Actors
  /\ pc["erase"] = "bump_epoch"
  /\ activationEpoch' = activationEpoch + 1
  /\ erased' = TRUE
  /\ pc' = [pc EXCEPT !["erase"] = "commit"]
  /\ UNCHANGED <<mLocks, cLocks, acctLock, attachLock, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

EraseCommit ==
  /\ "erase" \in Actors
  /\ pc["erase"] = "commit"
  /\ ReleaseAll("erase")
  /\ pc' = [pc EXCEPT !["erase"] = "done"]
  /\ UNCHANGED <<activationEpoch, erased, closerCommitted, closerCommitEpoch, sweepHasOverdue>>

Terminal ==
  /\ \A a \in Actors : pc[a] = "done"
  /\ UNCHANGED vars

Init ==
  /\ pc = [a \in Actors |-> "start"]
  /\ mLocks = [m \in Memories |-> [a \in Actors |-> "NONE"]]
  /\ cLocks = [c \in Commitments |-> [a \in Actors |-> "NONE"]]
  /\ acctLock = [a \in Actors |-> "NONE"]
  /\ attachLock = [a \in Actors |-> "NONE"]
  /\ activationEpoch = ExpectedEpoch
  /\ erased = FALSE
  /\ closerCommitted = FALSE
  /\ closerCommitEpoch = 0
  /\ sweepHasOverdue = FALSE

Next ==
  \/ SweepCandidatesEmpty \/ SweepCandidatesFound \/ SweepLockM1 \/ SweepLockM2
  \/ SweepLockC1 \/ SweepLockC2 \/ SweepInsertEvents \/ SweepSurfaced \/ SweepCommit
  \/ TransNormAttach \/ TransNormSkipAttach \/ TransNormLockM1 \/ TransNormUpdC1 \/ TransNormFkM1 \/ TransNormCommit
  \/ TransStampLockM1 \/ TransStampLockC1 \/ TransStampEpochFenced \/ TransStampEpochPass
  \/ TransStampWriteUpdate \/ TransStampWriteEvent \/ TransStampCommit
  \/ MatGuard \/ MatLockM1 \/ MatLockM2 \/ MatUpdC1 \/ MatCommit
  \/ ArchGuard \/ ArchAttach \/ ArchSkipAttach \/ ArchLockM1 \/ ArchLockC1 \/ ArchFkM1 \/ ArchCommit
  \/ EvGuard \/ EvLockM1 \/ EvLockC1 \/ EvCommit
  \/ EraseLockAcct \/ EraseUpdM1 \/ EraseUpdM2 \/ EraseUpdC1 \/ EraseUpdC2 \/ EraseBumpEpoch \/ EraseCommit
  \/ Terminal
====
