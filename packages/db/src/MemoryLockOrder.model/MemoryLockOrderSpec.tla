\* SPDX-License-Identifier: Apache-2.0
---- MODULE MemoryLockOrderSpec ----
EXTENDS MemoryLockOrder

TypeOK ==
  /\ mLocks \in [Memories -> [Actors -> LockModes \cup {"NONE"}]]
  /\ cLocks \in [Commitments -> [Actors -> LockModes \cup {"NONE"}]]
  /\ acctLock \in [Actors -> {"NONE", "SHARED", "EXCLUSIVE"}]
  /\ attachLock \in [Actors -> {"NONE", "EXCLUSIVE"}]
  /\ erased \in BOOLEAN
  /\ closerCommitted \in BOOLEAN
  /\ sweepHasOverdue \in BOOLEAN

MutualExclusionOnIncompatibleLocks ==
  /\ \A m \in Memories, a \in Actors, b \in Actors :
       a # b /\ mLocks[m][a] # "NONE" /\ mLocks[m][b] # "NONE" => ~Conflicts(mLocks[m][a], mLocks[m][b])
  /\ \A c \in Commitments, a \in Actors, b \in Actors :
       a # b /\ cLocks[c][a] # "NONE" /\ cLocks[c][b] # "NONE" => ~Conflicts(cLocks[c][a], cLocks[c][b])
  /\ \A a \in Actors, b \in Actors :
       a # b /\ acctLock[a] = "EXCLUSIVE" => acctLock[b] = "NONE"
  /\ \A a \in Actors, b \in Actors :
       a # b /\ attachLock[a] = "EXCLUSIVE" => attachLock[b] = "NONE"

MemoriesBeforeCommitmentsWhenHoldingUpdateConflict ==
  /\ \A a \in Actors, c \in Commitments :
       (cLocks[c][a] # "NONE" /\ Conflicts(cLocks[c][a], "SHARE")) =>
         ( \/ (a = "sweep" /\ ~sweepHasOverdue)
           \/ mLocks[CommitmentMemory(c)][a] # "NONE" )
  /\ ("sweep" \in Actors /\ pc["sweep"] \in {"lock_m1", "lock_m2", "fk_events"}) =>
       \A c \in Commitments : cLocks[c]["sweep"] = "NONE" \/ mLocks[CommitmentMemory(c)]["sweep"] # "NONE"

EpochFenceSerializedAgainstErasure ==
  /\ closerCommitted => closerCommitEpoch = ExpectedEpoch
  /\ erased => ~("transStamped" \in Actors /\ pc["transStamped"] \in {"write_update", "write_event"})

Spec == Init /\ [][Next]_vars
====
