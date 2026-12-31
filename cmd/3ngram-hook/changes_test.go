// SPDX-License-Identifier: Apache-2.0
package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

const (
	changesPath = "/api/v1/agent-sessions/changes"
	openPath    = "/api/v1/agent-sessions/open"
	oldID       = "0197f5b2-1c9a-7b3d-8f21-4a6c9e2d5e01"
	newID       = "0197f5b2-1c9a-7b3d-8f21-4a6c9e2d5e02"
	staleID     = "0197f5b2-1c9a-7b3d-8f21-4a6c9e2d5e04"
	doneID      = "0197f5b2-1c9a-7b3d-8f21-4a6c9e2d5e03"
)

const twoChanges = `{"sessionRunId":"` + testRunID + `","tracked":true,"remaining":3,"changes":[
	{"memoryId":"` + oldID + `","topic":"use A","kind":"superseded","successor":{"id":"` + newID + `","topic":"use B","state":"active"}},
	{"memoryId":"` + doneID + `","topic":"ship\n- it","kind":"resolved","successor":null}]}`

func sessionEvent(source string) string {
	return fmt.Sprintf(`{"session_id":"sess-changes","source":%q}`, source)
}

func briefingHook() int { return runBriefing(nil) }

// TestResumeAndCompactPrintOnlyTheRunWhenNothingChanged pins the point of
// #773: no second briefing in a session that already has one.
func TestResumeAndCompactPrintOnlyTheRunWhenNothingChanged(t *testing.T) {
	for _, source := range []string{"resume", "compact"} {
		t.Run(source, func(t *testing.T) {
			ls := newLifecycleServer(t, briefingWith(commitmentFixtures(2, 4)))
			out := captureHook(t, sessionEvent(source), briefingHook)

			if slices.Contains(ls.paths(), "/api/v1/briefing") {
				t.Fatalf("%s fetched the briefing: %v", source, ls.paths())
			}
			if want := sessionRunInstruction(testRunID, testAccountID) + "\n"; out != want {
				t.Fatalf("%s printed more than the run instruction:\n%s", source, out)
			}
		})
	}
}

func TestResumePrintsTheChangesOnce(t *testing.T) {
	ls := newLifecycleServer(t, briefingWith(commitmentFixtures(2, 4)))
	ls.changesBody = twoChanges
	out := captureHook(t, sessionEvent("resume"), briefingHook)

	for _, want := range []string{
		"- superseded: \"use A\" (`" + oldID + "`), now \"use B\" (`" + newID + "`, active)\n",
		// A topic cannot start a line of its own.
		"- resolved: \"ship - it\" (`" + doneID + "`)\n",
		"...and 3 more",
		testRunID,
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("missing %q in:\n%s", want, out)
		}
	}
	body := ls.bodyFor(t, changesPath)
	if len(body) != 2 || body["agent"] != "claude-code" || body["sessionId"] != "sess-changes" {
		t.Fatalf("changes body = %v, want the natural key alone", body)
	}
	open := ls.bodyFor(t, openPath)
	if _, present := open["watchedMemories"]; present {
		t.Fatalf("a tracked resume sent a watermark: %v", open)
	}
}

// TestUnknownSessionFallsBackToTheBriefing covers an unknown row, a server
// without the route (both 404) and a row an older hook opened.
func TestUnknownSessionFallsBackToTheBriefing(t *testing.T) {
	for name, set := range map[string]func(*lifecycleServer){
		"404":         func(ls *lifecycleServer) { ls.changesCode = http.StatusNotFound },
		"not tracked": func(ls *lifecycleServer) { ls.changesBody = `{"tracked":false,"changes":[],"remaining":0}` },
	} {
		t.Run(name, func(t *testing.T) {
			ls := newLifecycleServer(t, briefingWith(commitmentFixtures(2, 4)))
			set(ls)
			out := captureHook(t, sessionEvent("resume"), briefingHook)
			if !strings.Contains(out, "**Commitments**") {
				t.Fatalf("no briefing:\n%s", out)
			}
			open := ls.bodyFor(t, openPath)
			if rows, _ := open["watchedMemories"].([]any); open["source"] != "resume" || len(rows) != 2 {
				t.Fatalf("the fallback briefing left no watermark: %v", open)
			}
		})
	}
}

// TestFailedChangesReadSaysSo: silence must always mean "nothing changed".
func TestFailedChangesReadSaysSo(t *testing.T) {
	ls := newLifecycleServer(t, briefingWith(commitmentFixtures(2, 4)))
	ls.changesCode = http.StatusInternalServerError
	out := captureHook(t, sessionEvent("resume"), briefingHook)
	if !strings.Contains(out, "could not check") || !strings.Contains(out, testRunID) {
		t.Fatalf("failure not reported, or the run id was lost:\n%s", out)
	}
	if slices.Contains(ls.paths(), "/api/v1/briefing") {
		t.Fatalf("a failed read fetched the briefing")
	}
}

// TestStartupWatchesWhatSurvivedTheCut pins which rows are stamped, and that
// only rows the agent saw are.
func TestStartupWatchesWhatSurvivedTheCut(t *testing.T) {
	item := func(id, topic, kind string) map[string]any {
		return map[string]any{"id": id, "topic": topic, "memoryType": kind}
	}
	section := func(items ...any) map[string]any {
		return map[string]any{"count": len(items), "items": items}
	}
	commitment := commitmentFixtures(1, 4)[0]
	body, err := json.Marshal(map[string]any{
		"selector": map[string]any{"kind": "all"}, "overdue": section(commitment), "commitments": section(commitment),
		"blockers": section(item(oldID, "blocked", "blocker")), "staleCandidates": section(item("stale", "s", "note"), item(staleID, "old", "decision")),
		"recentDecisions": section(item(newID, "decided", "decision"), item(doneID, strings.Repeat("x", 900), "decision")),
		"preferences":     section(item("pref", "p", "preference")),
	})
	if err != nil {
		t.Fatal(err)
	}
	ls := newLifecycleServer(t, string(body))
	t.Setenv("BRIEFING_MAX_TOKENS", "100")
	captureHook(t, sessionEvent("startup"), briefingHook)

	got, _ := json.Marshal(ls.bodyFor(t, openPath)["watchedMemories"])
	want := fmt.Sprintf(`[{"id":%q,"state":"open"},{"id":%q,"state":"active"},{"id":%q,"state":"active"},{"id":%q,"state":"active"}]`,
		commitment.MemoryID, oldID, staleID, newID)
	if string(got) != want {
		t.Fatalf("watched = %s\nwant      %s", got, want)
	}
}

// TestOlderServerStillOpensTheSession: its strict body refuses the new key.
func TestOlderServerStillOpensTheSession(t *testing.T) {
	ls := newLifecycleServer(t, briefingWith(commitmentFixtures(1, 4)))
	ls.refuseWatched = true
	out := captureHook(t, sessionEvent("startup"), briefingHook)
	if !strings.Contains(out, testRunID) {
		t.Fatalf("the session lost its run id:\n%s", out)
	}
	opens := 0
	for _, path := range ls.paths() {
		if path == openPath {
			opens++
		}
	}
	if opens != 2 {
		t.Fatalf("%d opens, want the refused one and one retry", opens)
	}
}

// TestBriefingGivesUpWhatTheChangesReadSpent keeps the slowest fallback inside
// the 10 s hook timeout.
func TestBriefingGivesUpWhatTheChangesReadSpent(t *testing.T) {
	if got := (readConfig{}).briefingTimeout(); got != 5*time.Second {
		t.Fatalf("no start time: %v", got)
	}
	late := readConfig{started: time.Now().Add(-3 * time.Second)}
	if got := late.briefingTimeout(); got != 3*time.Second {
		t.Fatalf("after a slow read: %v, want 3s", got)
	}
}

func TestChangesSubcommand(t *testing.T) {
	hook := func() int { return runChanges(nil) }
	t.Run("prints changes and touches nothing else", func(t *testing.T) {
		ls := newLifecycleServer(t, briefingWith(nil))
		ls.changesBody = twoChanges
		out := captureHook(t, sessionEvent(""), hook)
		if !strings.Contains(out, "use B") || strings.Contains(out, testRunID) {
			t.Fatalf("unexpected output:\n%s", out)
		}
		if got := ls.paths(); len(got) != 1 || got[0] != changesPath {
			t.Fatalf("calls = %v, want the changes read alone", got)
		}
	})
	for name, set := range map[string]func(*testing.T, *lifecycleServer){
		"nothing changed": func(*testing.T, *lifecycleServer) {},
		"unknown session": func(_ *testing.T, ls *lifecycleServer) { ls.changesCode = http.StatusNotFound },
		"server error":    func(_ *testing.T, ls *lifecycleServer) { ls.changesCode = http.StatusInternalServerError },
		"sub-agent":       func(t *testing.T, _ *lifecycleServer) { t.Setenv("THREENGRAM_HOOK_ROLE", "subagent") },
	} {
		t.Run("silent: "+name, func(t *testing.T) {
			ls := newLifecycleServer(t, briefingWith(nil))
			set(t, ls)
			if out := captureHook(t, sessionEvent(""), hook); out != "" {
				t.Fatalf("printed %q", out)
			}
		})
	}
}

// TestChangesBlockStaysUnderTheHarnessLimit: past 10,000 characters a harness
// shows a preview instead of the text (#763).
func TestChangesBlockStaysUnderTheHarnessLimit(t *testing.T) {
	for _, char := range []string{"é", `"`, "\u200b", "\U0001F600"} {
		var resp sessionChangesResponse
		long := strings.Repeat(char, 256)
		for range 10 {
			var change memoryChange
			raw := fmt.Sprintf(`{"memoryId":%q,"topic":%q,"kind":"superseded","successor":{"id":%q,"topic":%q,"state":"waiting"}}`, oldID, long, newID, long)
			if err := json.Unmarshal([]byte(raw), &change); err != nil {
				t.Fatal(err)
			}
			resp.Changes = append(resp.Changes, change)
		}
		out := renderChanges(resp)
		if n := utf8.RuneCountInString(out); n > 8000 || !utf8.ValidString(out) {
			t.Fatalf("%q: block is %d characters, valid UTF-8: %t", char, n, utf8.ValidString(out))
		}
	}
}
