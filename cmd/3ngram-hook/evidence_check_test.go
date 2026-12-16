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
