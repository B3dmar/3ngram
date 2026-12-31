// SPDX-License-Identifier: Apache-2.0
package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"strings"
	"time"
	"unicode"
)

// Memory changes (issue #773, docs/concepts/session-continuity.mdx "Memory
// changes"). A resumed or compacted session already had its briefing, so it gets
// what changed since, not the briefing again. The server keeps the watermark and
// delivers each change once; this file only asks and prints.

// changesTimeout bounds the read. SessionStart spends it before anything else,
// and a UserPromptSubmit hook delays the user's own turn by it.
const changesTimeout = 2 * time.Second

// maxChangeTopic bounds one topic, in runes. Ten changes with two topics each
// stay far below the 10,000 characters a harness shows of one hook's output.
const maxChangeTopic = 120

// watchedMemory is one row of the `watchedMemories` stamp: a decision, blocker
// or commitment the agent was shown, and its state as shown.
type watchedMemory struct {
	ID    string `json:"id"`
	State string `json:"state"`
}

type memoryChange struct {
	MemoryID  string `json:"memoryId"`
	Topic     string `json:"topic"`
	Kind      string `json:"kind"`
	Successor *struct {
		ID    string `json:"id"`
		Topic string `json:"topic"`
		State string `json:"state"`
	} `json:"successor"`
}

type sessionChangesResponse struct {
	Tracked   bool           `json:"tracked"`
	Changes   []memoryChange `json:"changes"`
	Remaining int            `json:"remaining"`
}

type changesOutcome int

const (
	// changesFailed is the zero value on purpose: nobody may read an unfilled
	// result as "nothing changed".
	changesFailed changesOutcome = iota
	// changesTracked: the answer is complete, and may be "nothing".
	changesTracked
	// changesUnknown: no such row, a row without a watermark, or a server that
	// predates the route (its 404 looks the same). Only a briefing can help.
	changesUnknown
)

func (cfg readConfig) sessionChanges(key agentSessionKey) (sessionChangesResponse, changesOutcome) {
	var resp sessionChangesResponse
	body, err := json.Marshal(key)
	if err != nil {
		return resp, changesFailed
	}
	respBody, status, err := cfg.request("POST", "/api/v1/agent-sessions/changes", body, changesTimeout)
	if err == nil && status == http.StatusNotFound {
		return resp, changesUnknown
	}
	if err != nil || status >= 400 {
		logSessionFailure("agent-sessions/changes", status, err)
		return resp, changesFailed
	}
	if err := json.Unmarshal(respBody, &resp); err != nil {
		logSessionFailure("agent-sessions/changes", status, err)
		return resp, changesFailed
	}
	if !resp.Tracked {
		return resp, changesUnknown
	}
	return resp, changesTracked
}

// renderChanges returns "" when there is nothing to say. Topics are data other
// sessions wrote: each is flattened to one line and cut, so it cannot pose as
// another entry or fill the block.
func renderChanges(resp sessionChangesResponse) string {
	if len(resp.Changes) == 0 {
		return ""
	}
	var out strings.Builder
	out.WriteString("**3ngram: memories you were shown have changed**\n")
	for _, change := range resp.Changes {
		fmt.Fprintf(&out, "- %s: %q (`%s`)", change.Kind, oneLine(change.Topic), change.MemoryID)
		if next := change.Successor; next != nil {
			fmt.Fprintf(&out, ", now %q (`%s`, %s)", oneLine(next.Topic), next.ID, next.State)
		}
		out.WriteString("\n")
	}
	if resp.Remaining > 0 {
		fmt.Fprintf(&out, "...and %d more, shown next time. Run `briefing` to see the current state.\n", resp.Remaining)
	}
	return out.String()
}

// oneLine also drops what %q would escape, so a short topic cannot print long.
func oneLine(text string) string {
	text = strings.Map(func(r rune) rune {
		if unicode.IsPrint(r) || unicode.IsSpace(r) {
			return r
		}
		return -1
	}, text)
	runes := []rune(strings.Join(strings.Fields(text), " "))
	if len(runes) > maxChangeTopic {
		return string(runes[:maxChangeTopic]) + "..."
	}
	return string(runes)
}

// runChanges is the opt-in UserPromptSubmit hook. It prints the changes, or
// nothing at all: no change, no key, no session, a failure and an untracked
// session are all silent on stdout, and it always exits 0.
func runChanges(args []string) int {
	cwd, _ := os.Getwd()
	if hookSuppressed(cwd) || apiKey() == "" {
		return 0
	}
	var input struct {
		SessionID string `json:"session_id"`
	}
	if err := json.NewDecoder(os.Stdin).Decode(&input); err != nil {
		return 0
	}
	sessionID := strings.TrimSpace(input.SessionID)
	if sessionID == "" {
		return 0
	}
	resp, _ := resolveReadConfig().sessionChanges(agentSessionKey{Agent: deriveAgent(args), SessionID: sessionID})
	fmt.Print(renderChanges(resp))
	return 0
}
