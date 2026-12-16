// SPDX-License-Identifier: Apache-2.0
package main

import (
	"os"
	"os/exec"
	"syscall"
)

// commitmentCheckDisableEnvVar turns off the check SessionStart starts.
// Strictly "1", the spelling THREENGRAM_PRECHECK_DISABLE uses. `commitments
// check` still runs on demand.
const commitmentCheckDisableEnvVar = "THREENGRAM_COMMITMENT_CHECK_DISABLE"

// commitmentsCheckExecutable is the program SessionStart starts as
// `<it> commitments check`: this binary. Tests replace it so an in-process
// briefing never runs the test binary.
var commitmentsCheckExecutable = os.Executable

// startCommitmentsCheck starts `3ngram-hook commitments check` after a
// SessionStart briefing and does not wait for it (issue #662, criterion 9).
//
//   - Its own process group, so the process-group kill that ends the briefing
//     does not stop it.
//   - Stdin, stdout and stderr on the null device, so it holds none of the
//     briefing's pipes open: a harness reading the briefing to EOF never waits
//     for the check, and nothing the check prints reaches the session.
//   - Nothing about it reaches the briefing: a failure to start is dropped,
//     and the briefing's output and exit code are already settled when it is
//     called.
//
// The check keeps its own deadline, cache and lock (evidence_check.go), so a
// session that starts while another check runs costs one process that exits.
func startCommitmentsCheck() {
	if os.Getenv(commitmentCheckDisableEnvVar) == "1" {
		return
	}
	exe, err := commitmentsCheckExecutable()
	if err != nil {
		return
	}
	cmd := exec.Command(exe, "commitments", "check")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if cmd.Start() != nil {
		return
	}
	// Not waited for: when the briefing exits, the check is reparented and
	// reaped by init.
	_ = cmd.Process.Release()
}
