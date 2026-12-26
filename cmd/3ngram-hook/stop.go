// SPDX-License-Identifier: Apache-2.0
package main

import (
	"encoding/json"
	"os"
	"strings"
	"time"
)

// stopHeartbeatTimeout bounds the unconditional lease refresh. It is the first
// call the hook makes on every Stop and it is deliberately unchanged from the
// heartbeat-only step-5b hook.
const stopHeartbeatTimeout = 2 * time.Second

// stopInput is the main-agent Stop envelope. Claude Code and Codex send the same
// core fields; the hook reads only the session id. Every other field (the
// harness's `stop_hook_active`, `last_assistant_message`, background work
// lists) is deliberately not decoded: the heartbeat body is the natural key
// alone.
type stopInput struct {
	SessionID string `json:"session_id"`
}

// runStop is the main-agent Stop hook: it refreshes `last_seen_at` so the lease
// stays live across completed turns (docs/concepts/session-continuity.mdx
// layer 1 "Lease"). It never blocks, never prints, and exits 0 on every path
// including a dead server. The deprecated debrief nudge (closer deprecation
// step 3) is gone; THREENGRAM_STOP_NUDGE is ignored.
//
// `heartbeat` stays registered as an alias (main.go) so existing settings.json
// files keep working unchanged.
//
// Register main-agent Stop ONLY — not SubagentStop, not secondary worktrees,
// not THREENGRAM_HOOK_ROLE=subagent.
func runStop(args []string) int {
	cwd, _ := os.Getwd()
	if hookSuppressed(cwd) {
		return 0
	}
	if apiKey() == "" {
		return 0
	}

	var input stopInput
	if err := json.NewDecoder(os.Stdin).Decode(&input); err != nil {
		return 0
	}
	sessionID := strings.TrimSpace(input.SessionID)
	if sessionID == "" {
		return 0
	}

	key := agentSessionKey{Agent: deriveAgent(args), SessionID: sessionID}
	// A 404 here is ordinary: the binary may have been installed mid-session, so
	// Stop can fire for a conversation SessionStart never opened. sessionHeartbeat
	// logs and returns; there is nothing to create from Stop.
	sessionHeartbeat(key, stopHeartbeatTimeout)

	return 0
}
