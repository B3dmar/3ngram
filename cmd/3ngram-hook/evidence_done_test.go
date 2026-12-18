// SPDX-License-Identifier: Apache-2.0
package main

import "testing"

func TestParseDoneRef(t *testing.T) {
	cases := []struct {
		in     string
		ok     bool
		kind   string
		owner  string
		name   string
		number int
		memory string
	}{
		{in: "https://github.com/B3dmar/3ngram/pull/660", ok: true, kind: doneRefPull, owner: "B3dmar", name: "3ngram", number: 660},
		{in: "https://github.com/B3dmar/3ngram/issues/166", ok: true, kind: doneRefIssue, owner: "B3dmar", name: "3ngram", number: 166},
		{in: "https://github.com/a/b.c_d-e/issues/1", ok: true, kind: doneRefIssue, owner: "a", name: "b.c_d-e", number: 1},
		{in: "01A28082-428B-7A6E-AC2E-28AA00C849D4", ok: true, kind: doneRefMemory, memory: "01a28082-428b-7a6e-ac2e-28aa00c849d4"},
		{in: "http://github.com/B3dmar/3ngram/pull/660"},
		{in: "https://github.com/B3dmar/3ngram/pull/660/"},
		{in: "https://github.com/B3dmar/3ngram/pull/0660"},
		{in: "https://github.com/B3dmar/3ngram/commit/660"},
		{in: "https://github.com/B3dmar/../issues/1"},
		{in: "https://github.com/B3dmar/.../issues/1"},
		{in: "https://github.com/-x/y/issues/1"},
		{in: "https://gitlab.com/B3dmar/3ngram/issues/1"},
		{in: "B3dmar/3ngram#660"},
		{in: "01a28082-428b-7a6e-ac2e-28aa00c849d"},
		{in: ""},
	}
	for _, c := range cases {
		got, ok := parseDoneRef(c.in)
		if ok != c.ok {
			t.Errorf("%q: ok = %v", c.in, ok)
			continue
		}
		if !ok {
			continue
		}
		if got.Kind != c.kind || got.MemoryID != c.memory ||
			got.GitHub.Repo.Owner != c.owner || got.GitHub.Repo.Name != c.name || got.GitHub.Number != c.number {
			t.Errorf("%q: got %+v", c.in, got)
		}
	}
}

func TestGitHubDoneState(t *testing.T) {
	merged, completed, notPlanned, duplicate := "2026-12-16T18:22:15Z", "completed", "not_planned", "duplicate"
	pr := func(state string, mergedAt *string) githubEvidence {
		return githubEvidence{Type: "pull_request", State: state, MergedAt: mergedAt}
	}
	issue := func(state string, reason *string) githubEvidence {
		return githubEvidence{Type: "issue", State: state, StateReason: reason}
	}
	cases := []struct {
		name string
		kind string
		ev   githubEvidence
		want doneVerdict
	}{
		{"merged pull request", doneRefPull, pr("merged", &merged), doneVerdict{Done: true, State: doneStateMerged}},
		{"pull request closed unmerged", doneRefPull, pr("closed", nil), doneVerdict{Reason: notDoneClosedUnmerged}},
		{"open pull request", doneRefPull, pr("open", nil), doneVerdict{Reason: notDoneOpen}},
		{"issue closed completed", doneRefIssue, issue("closed", &completed), doneVerdict{Done: true, State: doneStateCompleted}},
		{"issue closed not planned", doneRefIssue, issue("closed", &notPlanned), doneVerdict{Reason: notDoneNotPlanned}},
		{"issue closed duplicate", doneRefIssue, issue("closed", &duplicate), doneVerdict{Reason: notDoneDuplicate}},
		{"issue closed with a null reason", doneRefIssue, issue("closed", nil), doneVerdict{Reason: notDoneNoReason}},
		{"open issue", doneRefIssue, issue("open", nil), doneVerdict{Reason: notDoneOpen}},
		{"an issue URL naming a merged pull request", doneRefIssue, pr("merged", &merged), doneVerdict{Reason: notDoneWrongKind}},
		{"a pull URL naming a completed issue", doneRefPull, issue("closed", &completed), doneVerdict{Reason: notDoneWrongKind}},
		{"not found", doneRefPull, githubEvidence{State: githubStateNotFound}, doneVerdict{Reason: notDoneNotFound}},
	}
	for _, c := range cases {
		if got := githubDoneState(c.kind, c.ev); got != c.want {
			t.Errorf("%s: got %+v, want %+v", c.name, got, c.want)
		}
	}
}

func TestMemoryDoneState(t *testing.T) {
	closedAt := "2026-12-16T10:00:00.000Z"
	open := jsonNullable{Present: true}
	closed := jsonNullable{Present: true, Value: &closedAt}
	cases := []struct {
		name string
		m    memoryDetail
		want doneVerdict
	}{
		{"resolved commitment", memoryDetail{MemoryType: "commitment", Status: "active", CommitmentStatus: "resolved", ValidTo: open}, doneVerdict{Done: true, State: doneStateResolved}},
		{"open commitment", memoryDetail{MemoryType: "commitment", Status: "active", CommitmentStatus: "open", ValidTo: open}, doneVerdict{Reason: notDoneNotResolved}},
		{"expired commitment", memoryDetail{MemoryType: "commitment", Status: "active", CommitmentStatus: "expired", ValidTo: open}, doneVerdict{Reason: notDoneNotResolved}},
		{"blocker resolve archived", memoryDetail{MemoryType: "blocker", Status: "archived", ValidTo: closed}, doneVerdict{Done: true, State: doneStateResolved}},
		{"blocker archived by the archive route", memoryDetail{MemoryType: "blocker", Status: "archived", ValidTo: open}, doneVerdict{Reason: notDoneNotResolved}},
		{"active blocker", memoryDetail{MemoryType: "blocker", Status: "active", ValidTo: open}, doneVerdict{Reason: notDoneNotResolved}},
		{"superseded commitment", memoryDetail{MemoryType: "commitment", Status: "active", ValidTo: closed}, doneVerdict{Reason: notDoneSuperseded}},
		{"superseded blocker", memoryDetail{MemoryType: "blocker", Status: "active", ValidTo: closed}, doneVerdict{Reason: notDoneSuperseded}},
		{"a note", memoryDetail{MemoryType: "note", Status: "active", ValidTo: open}, doneVerdict{Reason: notDoneUnknownType}},
	}
	for _, c := range cases {
		if got := memoryDoneState(c.m); got != c.want {
			t.Errorf("%s: got %+v, want %+v", c.name, got, c.want)
		}
	}
}
