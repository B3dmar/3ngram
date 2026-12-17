// SPDX-License-Identifier: Apache-2.0
package main

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// TestMain keeps every in-process briefing from starting a check, whose
// executable would be this test binary, and every built binary a test runs
// from starting one unless that test turns it on.
func TestMain(m *testing.M) {
	commitmentsCheckExecutable = func() (string, error) { return "", errors.New("tests start no check") }
	_ = os.Setenv(commitmentCheckDisableEnvVar, "1")
	os.Exit(m.Run())
}

// Criterion 9: whatever happens to the check, the briefing's output and exit
// code are what they are with the check off.
func TestBriefingIsTheSameWhateverTheCheckDoes(t *testing.T) {
	newLifecycleServer(t, briefingWith(nil))
	brief := func() (string, int) {
		var code int
		out := captureHook(t, `{"session_id":"sess-check","source":"startup"}`, func() int {
			code = runBriefing(nil)
			return code
		})
		return out, code
	}
	t.Setenv(commitmentCheckDisableEnvVar, "1")
	want, wantCode := brief()
	if wantCode != 0 || !strings.Contains(want, testRunID) {
		t.Fatalf("briefing with the check off: exit %d\n%s", wantCode, want)
	}

	t.Setenv(commitmentCheckDisableEnvVar, "")
	lookup := commitmentsCheckExecutable
	t.Cleanup(func() { commitmentsCheckExecutable = lookup })
	dir := t.TempDir()
	started := filepath.Join(dir, "started")
	stub := filepath.Join(dir, "check")
	script := "#!/bin/sh\necho \"$@\" > '" + started + "'\necho out; echo err >&2\nexit 3\n"
	if err := os.WriteFile(stub, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		name   string
		lookup func() (string, error)
	}{
		{"no executable", func() (string, error) { return "", errors.New("gone") }},
		{"cannot start", func() (string, error) { return filepath.Join(dir, "missing"), nil }},
		{"fails, printing to both streams", func() (string, error) { return stub, nil }},
	}
	for _, tc := range cases {
		commitmentsCheckExecutable = tc.lookup
		if got, code := brief(); got != want || code != wantCode {
			t.Errorf("%s: exit %d, output changed:\n%s", tc.name, code, got)
		}
	}
	// The failing stub did start, as `commitments check`.
	waitFor(t, 5*time.Second, "the stub check to start", func() bool {
		data, err := os.ReadFile(started)
		return err == nil && string(data) == "commitments check\n"
	})
}

// Criterion 9, measured through the built binary the way a harness runs it:
// the briefing in its own process group, its output read to EOF on pipes. The
// check stalls five seconds on its read. The briefing's wall time stays within
// 100 ms of the same command with the check off, its output is the same,
// nothing is left in its process group once it exits, and each check then
// finishes on its own.
func TestBriefingDoesNotWaitForTheCheck(t *testing.T) {
	bin := filepath.Join(t.TempDir(), "3ngram-hook")
	if out, err := exec.Command("go", "build", "-o", bin, ".").CombinedOutput(); err != nil {
		t.Fatalf("build: %v %s", err, out)
	}
	release := make(chan struct{})
	var mu sync.Mutex
	reads := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/me":
			_, _ = w.Write([]byte(`{"id":"` + testAccountID + `"}`))
		case "/api/v1/briefing":
			_, _ = w.Write([]byte(briefingWith(nil)))
		case "/api/v1/agent-sessions/open":
			_, _ = w.Write([]byte(`{"sessionRunId":"` + testRunID + `","activationEpoch":1,"created":true,"reopened":false}`))
		case doneWhenCheckRoute:
			mu.Lock()
			reads++
			mu.Unlock()
			select {
			case <-time.After(5 * time.Second):
			case <-release:
			}
			_, _ = w.Write([]byte(`{"commitments":[],"hasMore":false,"nextCursor":null}`))
		default:
			http.Error(w, "wrong path", http.StatusNotFound)
		}
	}))
	t.Cleanup(srv.Close)
	var once sync.Once
	releaseChecks := func() { once.Do(func() { close(release) }) }
	t.Cleanup(releaseChecks) // runs before srv.Close

	home, project := t.TempDir(), t.TempDir()
	run := func(check bool) (elapsed time.Duration, out string, pgid int, cache string) {
		t.Helper()
		cache = t.TempDir()
		disable := "1"
		if check {
			disable = ""
		}
		cmd := exec.Command(bin, "briefing")
		cmd.Dir = project // outside any git worktree, where the hook would stand down
		cmd.Stdin = strings.NewReader(`{"session_id":"sess-wall","source":"startup"}`)
		cmd.Env = append(os.Environ(), "HOME="+home, "XDG_CONFIG_HOME="+home, "XDG_CACHE_HOME="+cache,
			"THREENGRAM_API_BASE="+srv.URL, "THREENGRAM_API_KEY="+testAPIKey, "THREENGRAM_HOOK_ROLE=",
			"THREENGRAM_BRIEFING_KIND=all", "THREENGRAM_AGENT=claude-code", commitmentCheckDisableEnvVar+"="+disable)
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		start := time.Now()
		data, err := cmd.Output() // reads stdout and stderr to EOF, as a harness does
		elapsed = time.Since(start)
		if err != nil {
			t.Fatalf("briefing (check %v): %v", check, err)
		}
		return elapsed, string(data), cmd.Process.Pid, cache
	}

	_, want, _, _ := run(false) // warm the binary
	if !strings.Contains(want, testRunID) {
		t.Fatalf("briefing output:\n%s", want)
	}
	var off, on []time.Duration
	var pgids []int
	var caches []string
	for range 5 {
		d, out, _, _ := run(false)
		off = append(off, d)
		if out != want {
			t.Errorf("output with the check off changed:\n%s", out)
		}
		d, out, pgid, cache := run(true)
		on = append(on, d)
		pgids, caches = append(pgids, pgid), append(caches, cache)
		if out != want {
			t.Errorf("output with the check on changed:\n%s", out)
		}
	}
	t.Logf("median briefing wall time: %v with the check, %v without", median(on), median(off))
	if gap := median(on) - median(off); gap >= 100*time.Millisecond {
		t.Errorf("the briefing waited for the check: median %v with it, %v without (off %v, on %v)", median(on), median(off), off, on)
	}

	// Each check started and is still on its stalled read; the briefings have
	// exited and left nothing in their process groups for a kill to reach.
	waitFor(t, 10*time.Second, "every check to start its read", func() bool {
		mu.Lock()
		defer mu.Unlock()
		return reads == len(pgids)
	})
	for _, pgid := range pgids {
		if err := syscall.Kill(-pgid, 0); !errors.Is(err, syscall.ESRCH) {
			t.Errorf("the briefing's process group %d still has a process (%v)", pgid, err)
		}
	}
	releaseChecks()
	for _, cache := range caches {
		waitFor(t, 10*time.Second, "a check to finish", func() bool {
			_, err := os.Stat(filepath.Join(cache, "3ngram", checkCacheFile))
			return err == nil
		})
	}
}

func median(ds []time.Duration) time.Duration {
	sorted := slices.Clone(ds)
	slices.Sort(sorted)
	return sorted[len(sorted)/2]
}

func waitFor(t *testing.T, limit time.Duration, what string, done func() bool) {
	t.Helper()
	deadline := time.Now().Add(limit)
	for !done() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(20 * time.Millisecond)
	}
}
