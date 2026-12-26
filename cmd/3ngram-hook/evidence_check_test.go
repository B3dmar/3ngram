// SPDX-License-Identifier: Apache-2.0
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// checkServer is a fake 3ngram API for `commitments check`: the done-when
// read, memory GETs and the staging POST, and nothing else.
type checkServer struct {
	t        *testing.T
	mu       sync.Mutex
	pages    map[string]string // cursor ("" for none) -> page JSON
	memories map[string]string // memory id -> detail JSON
	outcome  string            // staging outcome, or "" to answer 409
	status   int               // when set, every request answers this status
	requests []string
	staged   []stageBody
	cursors  []string
}

func newCheckServer(t *testing.T) *checkServer {
	t.Helper()
	s := &checkServer{t: t, pages: map[string]string{}, memories: map[string]string{}, outcome: stageStaged}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.requests = append(s.requests, r.Method+" "+r.URL.Path)
		if r.Header.Get("X-API-Key") != testAPIKey {
			t.Errorf("%s %s without the key", r.Method, r.URL.Path)
		}
		if s.status != 0 {
			w.WriteHeader(s.status)
			return
		}
		switch {
		case r.Method == http.MethodGet && r.URL.Path == doneWhenCheckRoute:
			cursor := r.URL.Query().Get("cursor")
			s.cursors = append(s.cursors, cursor)
			page, ok := s.pages[cursor]
			if !ok {
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(`{"error":"invalid_input"}`))
				return
			}
			_, _ = w.Write([]byte(page))
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/api/v1/memories/"):
			body, ok := s.memories[strings.TrimPrefix(r.URL.Path, "/api/v1/memories/")]
			if !ok {
				w.WriteHeader(http.StatusNotFound)
				_, _ = w.Write([]byte(`{"error":"not_found"}`))
				return
			}
			_, _ = w.Write([]byte(body))
		case r.Method == http.MethodPost && r.URL.Path == evidenceStageRoute:
			data, _ := io.ReadAll(r.Body)
			var body stageBody
			if err := json.Unmarshal(data, &body); err != nil {
				t.Errorf("stage body: %v", err)
			}
			s.staged = append(s.staged, body)
			if s.outcome == "" {
				w.WriteHeader(http.StatusConflict)
				_, _ = w.Write([]byte(`{"error":"evidence_refused","detail":"x"}`))
				return
			}
			_, _ = w.Write([]byte(`{"outcome":"` + s.outcome + `","proposal":{}}`))
		default:
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(srv.Close)
	t.Setenv("THREENGRAM_API_BASE", srv.URL)
	t.Setenv("THREENGRAM_API_KEY", testAPIKey)
	isolateKeyFiles(t)
	t.Setenv("XDG_CACHE_HOME", t.TempDir())
	return s
}

func (s *checkServer) page(cursor string, next *string, items ...map[string]string) {
	rows := make([]map[string]string, 0, len(items))
	for _, it := range items {
		rows = append(rows, map[string]string{
			"id": it["id"], "memoryId": it["memoryId"], "status": "open",
			"doneWhen": it["doneWhen"], "updatedAt": "2026-12-01T00:00:00.000Z",
		})
	}
	data, _ := json.Marshal(map[string]any{"commitments": rows, "hasMore": next != nil, "nextCursor": next})
	s.pages[cursor] = string(data)
}

func (s *checkServer) snapshot() ([]string, []stageBody, []string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.requests...), append([]stageBody(nil), s.staged...), append([]string(nil), s.cursors...)
}

// targetUUID is a memory id a doneWhen names.
func targetUUID(n int) string { return fmt.Sprintf("00000000-0000-4000-8000-b0%010d", n) }

func commitmentFor(n int, doneWhen string) map[string]string {
	return map[string]string{"id": uuidFor("c", n), "memoryId": uuidFor("m", n), "doneWhen": doneWhen}
}

type checkRun struct {
	code    int
	summary checkSummary
	stderr  string
}

func runCheck(t *testing.T, ctx context.Context, now time.Time) checkRun {
	t.Helper()
	var stdout, stderr bytes.Buffer
	code := commitmentsCheckMain(ctx, nil, &stdout, &stderr, func() time.Time { return now })
	var summary checkSummary
	if err := json.Unmarshal(stdout.Bytes(), &summary); err != nil {
		t.Fatalf("stdout %q: %v", stdout.String(), err)
	}
	return checkRun{code, summary, stderr.String()}
}

const (
	prMerged   = "https://github.com/B3dmar/3ngram/pull/660"
	prUnmerged = "https://github.com/B3dmar/3ngram/pull/599"
	issueDone  = "https://github.com/B3dmar/3ngram/issues/166"
	issueNot   = "https://github.com/B3dmar/3ngram/issues/230"
	issueOpen  = "https://github.com/B3dmar/3ngram/issues/646"
)

var checkNow = time.Date(2026, 12, 16, 21, 0, 0, 0, time.UTC)

// The spec's sample: six commitments, one per reference. Three stage, three do
// not; nothing on stderr names a reference.
func sampleServer(t *testing.T) (*checkServer, string) {
	s := newCheckServer(t)
	resolved := targetUUID(1)
	s.memories[resolved] = `{"id":"` + resolved + `","memoryType":"commitment","status":"active","commitmentStatus":"resolved","validTo":null}`
	s.page("", nil,
		commitmentFor(1, prMerged), commitmentFor(2, prUnmerged), commitmentFor(3, issueDone),
		commitmentFor(4, issueNot), commitmentFor(5, issueOpen), commitmentFor(6, resolved))
	return s, resolved
}

func TestCommitmentsCheckStagesEachDoneReference(t *testing.T) {
	gh := installFakeGH(t)
	s, resolved := sampleServer(t)

	r := runCheck(t, context.Background(), checkNow)
	if r.code != 0 {
		t.Fatalf("exit %d", r.code)
	}
	_, staged, _ := s.snapshot()
	at := "2026-12-16T21:00:00.000Z"
	want := []stageBody{
		{uuidFor("m", 1), prMerged, doneStateMerged, at},
		{uuidFor("m", 3), issueDone, doneStateCompleted, at},
		{uuidFor("m", 6), resolved, doneStateResolved, at},
	}
	if len(staged) != len(want) {
		t.Fatalf("staged %+v", staged)
	}
	for i := range want {
		if staged[i] != want[i] {
			t.Errorf("staged[%d] = %+v, want %+v", i, staged[i], want[i])
		}
	}
	if r.summary != (checkSummary{Read: 6, NotDone: 3, Staged: 3}) {
		t.Errorf("summary = %+v", r.summary)
	}
	if len(gh.calls()) != 5 {
		t.Errorf("gh calls = %v", gh.calls())
	}
	for _, ref := range []string{"github.com", "B3dmar", "#", resolved} {
		if strings.Contains(r.stderr, ref) {
			t.Errorf("stderr names a reference (%q): %q", ref, r.stderr)
		}
	}

	// Within 24 hours nothing is checked again; after, everything is.
	again := runCheck(t, context.Background(), checkNow.Add(23*time.Hour))
	if again.summary != (checkSummary{Read: 6, Cached: 6}) || len(gh.calls()) != 5 {
		t.Errorf("within 24h: %+v, gh calls %d", again.summary, len(gh.calls()))
	}
	later := runCheck(t, context.Background(), checkNow.Add(25*time.Hour))
	if later.summary.Cached != 0 || later.summary.Staged != 3 || len(gh.calls()) != 10 {
		t.Errorf("after 24h: %+v, gh calls %d", later.summary, len(gh.calls()))
	}

	// The cache holds hashes, never a reference.
	data, err := os.ReadFile(filepath.Join(os.Getenv("XDG_CACHE_HOME"), "3ngram", "commitment-checks.json"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), "github") || strings.Contains(string(data), resolved) {
		t.Errorf("cache stores a reference: %s", data)
	}
	if info, err := os.Stat(filepath.Join(os.Getenv("XDG_CACHE_HOME"), "3ngram", "commitment-checks.json")); err != nil || info.Mode().Perm() != 0o600 {
		t.Errorf("cache mode = %v, %v", info.Mode().Perm(), err)
	}
}

func TestCommitmentsCheckFollowsTheCursor(t *testing.T) {
	installFakeGH(t)
	s := newCheckServer(t)
	next := "2026-12-01T00:00:00.000000Z_" + uuidFor("c", 1)
	s.page("", &next, commitmentFor(1, issueOpen))
	s.page(next, nil, commitmentFor(2, prUnmerged))

	first := runCheck(t, context.Background(), checkNow)
	second := runCheck(t, context.Background(), checkNow)
	third := runCheck(t, context.Background(), checkNow.Add(time.Minute))
	_, _, cursors := s.snapshot()
	if strings.Join(cursors, ",") != ","+next+"," {
		t.Fatalf("cursors sent = %q", cursors)
	}
	if !first.summary.HasMore || second.summary.HasMore || third.summary.Cached != 1 {
		t.Errorf("summaries %+v %+v %+v", first.summary, second.summary, third.summary)
	}

	// A cursor the server refuses is dropped, so the next run starts over.
	s.mu.Lock()
	delete(s.pages, next)
	s.mu.Unlock()
	refused := runCheck(t, context.Background(), checkNow.Add(3*time.Minute))
	restarted := runCheck(t, context.Background(), checkNow.Add(4*time.Minute))
	if refused.summary.Failed != 1 || restarted.summary.Read != 1 {
		t.Errorf("refused %+v, restarted %+v", refused.summary, restarted.summary)
	}
}

func TestCommitmentsCheckWithoutGitHubStillChecksMemories(t *testing.T) {
	gh := installFakeGH(t)
	if err := os.WriteFile(filepath.Join(gh.dir, "unauthenticated"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	s, _ := sampleServer(t)

	r := runCheck(t, context.Background(), checkNow)
	_, staged, _ := s.snapshot()
	if r.code != 0 || len(staged) != 1 || staged[0].ObservedState != doneStateResolved {
		t.Fatalf("exit %d staged %+v", r.code, staged)
	}
	// The first GitHub lookup reports the sign-in once; the rest wait.
	if len(gh.calls()) != 1 || r.summary.Failed != 1 || r.summary.Deferred != 4 {
		t.Errorf("gh calls %d summary %+v", len(gh.calls()), r.summary)
	}
	if !strings.Contains(r.stderr, "github: "+kindGHUnauthenticated) {
		t.Errorf("stderr = %q", r.stderr)
	}
	// Nothing GitHub was remembered as checked: signed in, the next run reads it.
	if err := os.Remove(filepath.Join(gh.dir, "unauthenticated")); err != nil {
		t.Fatal(err)
	}
	next := runCheck(t, context.Background(), checkNow.Add(time.Minute))
	if next.summary.Staged != 2 || next.summary.Cached != 1 {
		t.Errorf("after sign-in: %+v", next.summary)
	}
}

func TestCommitmentsCheckFailuresExitZero(t *testing.T) {
	t.Run("the API is down", func(t *testing.T) {
		installFakeGH(t)
		s, _ := sampleServer(t)
		s.status = http.StatusServiceUnavailable
		r := runCheck(t, context.Background(), checkNow)
		if r.code != 0 || r.summary != (checkSummary{Failed: 1}) || !strings.Contains(r.stderr, "done-when: unavailable") {
			t.Errorf("exit %d summary %+v stderr %q", r.code, r.summary, r.stderr)
		}
	})
	t.Run("no API key", func(t *testing.T) {
		newCheckServer(t)
		t.Setenv("THREENGRAM_API_KEY", "")
		r := runCheck(t, context.Background(), checkNow)
		if r.code != 0 || !strings.Contains(r.stderr, "no API key") {
			t.Errorf("exit %d stderr %q", r.code, r.stderr)
		}
	})
	t.Run("gh outlives the deadline", func(t *testing.T) {
		installFakeGH(t)
		t.Setenv("GH_FAKE_SLEEP", "5")
		s := newCheckServer(t)
		s.page("", nil, commitmentFor(1, prMerged))
		ctx, cancel := context.WithTimeout(context.Background(), 400*time.Millisecond)
		defer cancel()
		start := time.Now()
		r := runCheck(t, ctx, checkNow)
		if time.Since(start) > 3*time.Second {
			t.Fatalf("the check outlived its deadline")
		}
		_, staged, _ := s.snapshot()
		if r.code != 0 || len(staged) != 0 || r.summary.Failed != 1 {
			t.Errorf("exit %d staged %d summary %+v", r.code, len(staged), r.summary)
		}
	})
	t.Run("a refused stage is reported and remembered", func(t *testing.T) {
		installFakeGH(t)
		s := newCheckServer(t)
		s.outcome = ""
		s.page("", nil, commitmentFor(1, prMerged))
		r := runCheck(t, context.Background(), checkNow)
		if r.summary.Refused != 1 || !strings.Contains(r.stderr, uuidFor("m", 1)+": staging refused") {
			t.Errorf("summary %+v stderr %q", r.summary, r.stderr)
		}
		if again := runCheck(t, context.Background(), checkNow.Add(time.Hour)); again.summary.Cached != 1 {
			t.Errorf("refusal not remembered: %+v", again.summary)
		}
	})
}

func TestCommitmentsCheckReportsASupersededMemory(t *testing.T) {
	installFakeGH(t)
	s := newCheckServer(t)
	target := targetUUID(2)
	s.memories[target] = `{"id":"` + target + `","memoryType":"commitment","status":"active","validTo":"2026-12-15T00:00:00.000Z"}`
	s.page("", nil, commitmentFor(1, target))
	r := runCheck(t, context.Background(), checkNow)
	_, staged, _ := s.snapshot()
	if len(staged) != 0 || r.summary.NotDone != 1 {
		t.Fatalf("staged %d summary %+v", len(staged), r.summary)
	}
	if !strings.Contains(r.stderr, uuidFor("m", 1)+": done-when memory superseded") || strings.Contains(r.stderr, target) {
		t.Errorf("stderr = %q", r.stderr)
	}
}

// Review round 1: a reference two commitments share is read once and staged
// for each, on one page and across pages.
func TestCommitmentsCheckStagesEveryCommitmentSharingAReference(t *testing.T) {
	gh := installFakeGH(t)
	s := newCheckServer(t)
	next := "2026-12-01T00:00:00.000000Z_" + uuidFor("c", 2)
	s.page("", &next, commitmentFor(1, prMerged), commitmentFor(2, prMerged))
	s.page(next, nil, commitmentFor(3, prMerged))

	first := runCheck(t, context.Background(), checkNow)
	second := runCheck(t, context.Background(), checkNow.Add(time.Minute))
	_, staged, _ := s.snapshot()
	var ids []string
	for _, b := range staged {
		ids = append(ids, b.MemoryID)
	}
	want := uuidFor("m", 1) + "," + uuidFor("m", 2) + "," + uuidFor("m", 3)
	if strings.Join(ids, ",") != want || len(gh.calls()) != 1 {
		t.Fatalf("staged %v, gh calls %d", ids, len(gh.calls()))
	}
	if first.summary.Staged != 2 || second.summary.Staged != 1 {
		t.Errorf("summaries %+v %+v", first.summary, second.summary)
	}
	// Review round 2: a reused observation keeps the time it was read.
	readAt := checkNow.UTC().Format(observedAtLayout)
	for _, b := range staged {
		if b.ObservedAt != readAt {
			t.Errorf("observedAt %s, want the first read's %s", b.ObservedAt, readAt)
		}
	}
	// The next day the reference is read once more and each commitment staged
	// once more (the server answers pending for a proposal still waiting).
	runCheck(t, context.Background(), checkNow.Add(25*time.Hour))
	if _, staged, _ := s.snapshot(); len(staged) != 5 || len(gh.calls()) != 2 {
		t.Errorf("next day: staged %d, gh calls %d", len(staged), len(gh.calls()))
	}
}

// Review round 1: one run at a time. A run that finds the lock held checks
// nothing and still exits 0.
func TestCommitmentsCheckOneRunAtATime(t *testing.T) {
	gh := installFakeGH(t)
	s := newCheckServer(t)
	s.page("", nil, commitmentFor(1, prMerged))
	path, _ := checkCachePath()
	unlock, ok := lockCheckCache(context.Background(), path)
	if !ok {
		t.Fatal("could not take the lock")
	}
	held := runCheck(t, context.Background(), checkNow)
	requests, _, _ := s.snapshot()
	if held.code != 0 || len(requests) != 0 || len(gh.calls()) != 0 || !strings.Contains(held.stderr, "another check is running") {
		t.Fatalf("with the lock held: exit %d, %d requests, stderr %q", held.code, len(requests), held.stderr)
	}
	unlock()
	if free := runCheck(t, context.Background(), checkNow); free.summary.Staged != 1 {
		t.Errorf("after release: %+v", free.summary)
	}
}

// Review round 1: an archived blocker with closed validity was resolved, or
// archived and then revised. Its history decides.
func TestCommitmentsCheckTellsAResolvedBlockerFromARevisedOne(t *testing.T) {
	installFakeGH(t)
	s := newCheckServer(t)
	resolved, revised := targetUUID(3), targetUUID(4)
	blocker := func(id string) string {
		return `{"id":"` + id + `","memoryType":"blocker","status":"archived","validTo":"2026-12-15T00:00:00.000Z"}`
	}
	history := func(edge string) string {
		successors := `[]`
		if edge != "" {
			successors = `[{"memory":{"id":"` + targetUUID(9) + `"},"edge":{"edgeType":"` + edge + `"}}]`
		}
		return `{"directRelationships":{"predecessors":[],"successors":` + successors + `,"truncated":false}}`
	}
	s.memories[resolved] = blocker(resolved)
	s.memories[resolved+"/history"] = history("")
	s.memories[revised] = blocker(revised)
	s.memories[revised+"/history"] = history("supersedes")
	s.page("", nil, commitmentFor(1, resolved), commitmentFor(2, revised))

	r := runCheck(t, context.Background(), checkNow)
	_, staged, _ := s.snapshot()
	if len(staged) != 1 || staged[0].MemoryID != uuidFor("m", 1) || staged[0].ObservedState != doneStateResolved {
		t.Fatalf("staged %+v", staged)
	}
	if !strings.Contains(r.stderr, uuidFor("m", 2)+": done-when memory superseded") {
		t.Errorf("stderr = %q", r.stderr)
	}
}

// Review round 1: a page with work a retry could finish is read again on the
// next run; a signed-out gh, which needs the user, does not hold the walk.
func TestCommitmentsCheckRetriesAPageAfterATransientFailure(t *testing.T) {
	gh := installFakeGH(t)
	s := newCheckServer(t)
	next := "2026-12-01T00:00:00.000000Z_" + uuidFor("c", 1)
	s.page("", &next, commitmentFor(1, prMerged))
	s.page(next, nil, commitmentFor(2, issueDone))
	limited := filepath.Join(gh.dir, "ratelimited")
	if err := os.WriteFile(limited, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	runCheck(t, context.Background(), checkNow)
	if err := os.Remove(limited); err != nil {
		t.Fatal(err)
	}
	recovered := runCheck(t, context.Background(), checkNow.Add(time.Minute))
	runCheck(t, context.Background(), checkNow.Add(2*time.Minute))
	_, staged, cursors := s.snapshot()
	if strings.Join(cursors, ",") != ",,"+next || recovered.summary.Staged != 1 || len(staged) != 2 {
		t.Fatalf("cursors %q, recovered %+v, staged %d", cursors, recovered.summary, len(staged))
	}

	unauth := filepath.Join(gh.dir, "unauthenticated")
	if err := os.WriteFile(unauth, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	runCheck(t, context.Background(), checkNow.Add(26*time.Hour))
	runCheck(t, context.Background(), checkNow.Add(26*time.Hour+time.Minute))
	if _, _, cursors := s.snapshot(); strings.Join(cursors[3:], ",") != ","+next {
		t.Errorf("signed out, cursors %q", cursors[3:])
	}
}

// Review round 2: a blocker is done only on its whole history. A revising
// edge in view settles it; otherwise an unavailable lineage section is
// retried with its page, and a truncated list stages nothing.
func TestCommitmentsCheckNeedsTheBlockersWholeHistory(t *testing.T) {
	blocker := func(id string) string {
		return `{"id":"` + id + `","memoryType":"blocker","status":"archived","validTo":"2026-12-15T00:00:00.000Z"}`
	}
	history := func(edge string, truncated bool, lineage string) string {
		successors := `[]`
		if edge != "" {
			successors = `[{"memory":{"id":"` + targetUUID(9) + `"},"edge":{"edgeType":"` + edge + `"}}]`
		}
		sections := ""
		if lineage != "" {
			sections = `,"sections":{"lineage":"` + lineage + `","events":"ok"}`
		}
		return `{"directRelationships":{"predecessors":[],"successors":` + successors + `,"truncated":` + strconv.FormatBool(truncated) + `}` + sections + `}`
	}
	cases := []struct {
		name, history, stderr string
		staged                int
		holdsPage             bool
	}{
		{"complete, sections ok", history("", false, "ok"), "", 1, false},
		{"lineage unavailable", history("", false, "unavailable"), "history_unavailable", 0, true},
		{"truncated", history("", true, "ok"), "history_truncated", 0, false},
		{"truncated with a revising edge", history("updates", true, "ok"), "done-when memory superseded", 0, false},
		{"no truncated flag", `{"directRelationships":{"predecessors":[],"successors":[]}}`, "bad_response", 0, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			installFakeGH(t)
			s := newCheckServer(t)
			target := targetUUID(5)
			s.memories[target] = blocker(target)
			s.memories[target+"/history"] = tc.history
			next := "2026-12-01T00:00:00.000000Z_" + uuidFor("c", 1)
			s.page("", &next, commitmentFor(1, target))
			s.page(next, nil)
			r := runCheck(t, context.Background(), checkNow)
			runCheck(t, context.Background(), checkNow.Add(time.Minute))
			_, staged, cursors := s.snapshot()
			if len(staged) != tc.staged || (tc.stderr != "" && !strings.Contains(r.stderr, tc.stderr)) {
				t.Fatalf("staged %d, stderr %q", len(staged), r.stderr)
			}
			if held := cursors[1] == ""; held != tc.holdsPage {
				t.Errorf("cursors %q, want the page held: %v", cursors, tc.holdsPage)
			}
		})
	}
}
