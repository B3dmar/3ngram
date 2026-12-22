\* SPDX-License-Identifier: Apache-2.0
---- MODULE MCMemoryLockOrder ----
EXTENDS MemoryLockOrderSpec

MC_Memories == {"M1", "M2"}
MC_Commitments == {"C1", "C2"}
MC_Actors == {"sweep", "transNormal", "transStamped", "materialize", "archive", "stageEvidence", "erase"}
MC_ExpectedEpoch == 1
====
