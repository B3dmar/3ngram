// SPDX-License-Identifier: Apache-2.0
package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestBriefingAllowsVerifiedWritesWithoutHookCredential(t *testing.T) {
	for _, state := range []string{"missing", "blank", "unreadable"} {
		for _, source := range []string{"startup", "resume", "compact"} {
			t.Run(state+"/"+source, func(t *testing.T) {
				ls := newLifecycleServer(t, briefingWith(nil))
				unavailableCredential(t, state)
				out := captureHook(t, fmt.Sprintf(`{"session_id":"fixture-session","source":%q}`, source), func() int {
					return runBriefing(nil)
				})
				assertOptionalAttributionInstruction(t, out)
				if strings.Contains(out, "**3ngram session run**") || strings.Contains(out, testRunID) {
					t.Fatal("unavailable credential exposed a run ID")
				}
				if len(ls.paths()) != 0 {
					t.Fatal("unavailable credential must make no network requests")
				}
			})
		}
	}
}

func TestBriefingWithoutCredentialKeepsNonSessionsSilent(t *testing.T) {
	for _, tc := range []struct{ name, payload, role string }{
		{"manual", "", ""}, {"no session", `{}`, ""},
		{"blank session", `{"session_id":"  "}`, ""},
		{"suppressed manual", "", "subagent"},
		{"suppressed no session", `{}`, "subagent"},
		{"suppressed blank session", `{"session_id":"  "}`, "subagent"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ls := newLifecycleServer(t, briefingWith(nil))
			unavailableCredential(t, "missing")
			t.Setenv("THREENGRAM_HOOK_ROLE", tc.role)
			out := captureHook(t, tc.payload, func() int { return runBriefing(nil) })
			if out != "" || len(ls.paths()) != 0 {
				t.Fatal("manual, absent and sessionless suppressed calls must stay silent without requests")
			}
		})
	}
}

func TestSuppressedBriefingEmitsFallbackWithoutNetworkOrLifecycle(t *testing.T) {
	mainRepo := t.TempDir()
	gitInit(t, mainRepo)
	linkedDir := filepath.Join(t.TempDir(), "linked")
	cmd := exec.Command("git", "-C", mainRepo, "worktree", "add", "-q", "-b", "suppressed-check", linkedDir)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git worktree add: %v\n%s", err, out)
	}

	modes := []struct {
		name string
		dir  string
		role string
	}{
		{"secondary worktree", linkedDir, ""},
		{"subagent role", mainRepo, "subagent"},
	}
	creds := []string{"with-key", "missing"}
	sources := []string{"startup", "resume", "compact", "clear"}

	for _, mode := range modes {
		for _, cred := range creds {
			for _, source := range sources {
				t.Run(fmt.Sprintf("%s/%s/%s", mode.name, cred, source), func(t *testing.T) {
					ls := newLifecycleServer(t, briefingWith(nil))
					if cred == "missing" {
						unavailableCredential(t, "missing")
					}
					t.Chdir(mode.dir)
					t.Setenv("THREENGRAM_HOOK_ROLE", mode.role)

					payload := fmt.Sprintf(`{"session_id":"fixture-session","source":%q}`, source)
					out := captureHook(t, payload, func() int { return runBriefing(nil) })
					assertOptionalAttributionInstruction(t, out)
					if strings.Contains(out, "**3ngram session run**") || strings.Contains(out, testRunID) {
						t.Fatal("suppressed briefing exposed a session run ID")
					}
					if len(ls.paths()) != 0 {
						t.Fatalf("suppressed briefing made network requests: %v", ls.paths())
					}

					stopOut := captureHook(t, `{"session_id":"fixture-session"}`, func() int { return runStop(nil) })
					closeOut := captureHook(t, `{"session_id":"fixture-session"}`, func() int { return runClose(nil) })
					if stopOut != "" || closeOut != "" || len(ls.paths()) != 0 {
						t.Fatalf("suppressed stop/close wrote output or hit network: paths=%v", ls.paths())
					}
				})
			}

			t.Run(fmt.Sprintf("%s/%s/sessionless", mode.name, cred), func(t *testing.T) {
				for _, payload := range []string{"", `{}`, `{"session_id":"  "}`} {
					ls := newLifecycleServer(t, briefingWith(nil))
					if cred == "missing" {
						unavailableCredential(t, "missing")
					}
					t.Chdir(mode.dir)
					t.Setenv("THREENGRAM_HOOK_ROLE", mode.role)
					out := captureHook(t, payload, func() int { return runBriefing(nil) })
					if out != "" || len(ls.paths()) != 0 {
						t.Fatalf("sessionless suppressed call must stay silent without requests, got out=%q paths=%v", out, ls.paths())
					}
				}
			})
		}
	}
}

func unavailableCredential(t *testing.T, state string) {
	t.Helper()
	isolateKeyFiles(t)
	t.Setenv("THREENGRAM_API_KEY", "")
	for _, path := range apiKeyFilePaths() {
		if state == "missing" {
			continue
		}
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		var err error
		if state == "unreadable" {
			// A directory guarantees ReadFile fails even when tests run as root.
			err = os.Mkdir(path, 0700)
		} else {
			err = os.WriteFile(path, []byte(" \n\t"), 0600)
		}
		if err != nil {
			t.Fatal(err)
		}
	}
}
