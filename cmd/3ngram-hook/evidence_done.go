// SPDX-License-Identifier: Apache-2.0
package main

import (
	"regexp"
	"strconv"
	"strings"
)

// The done-condition a commitment declares (issue #662): a GitHub issue or pull
// request URL, or the memory id of a commitment or blocker. The server's
// schema (packages/schema/src/done-when.ts) is the one validator of what may be
// stored; this file only reads back what it stored, and anything it does not
// recognise is skipped, never guessed at.

const (
	doneRefIssue  = "github_issue"
	doneRefPull   = "github_pull"
	doneRefMemory = "memory"

	// The done state the staging route requires for each kind.
	doneStateMerged    = "merged"
	doneStateCompleted = "completed"
	doneStateResolved  = "resolved"
)

// GITHUB_DONE_WHEN_PATTERN without its lookahead, which Go's regexp lacks: a
// repository name made only of dots is refused separately in parseDoneRef.
var (
	doneWhenGitHub = regexp.MustCompile(`^https://github\.com/([A-Za-z0-9][A-Za-z0-9-]{0,38})/([A-Za-z0-9._-]{1,100})/(issues|pull)/([1-9][0-9]{0,9})$`)
	doneWhenMemory = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)
)

// doneRef is a parsed doneWhen.
type doneRef struct {
	Kind     string
	GitHub   githubRef
	MemoryID string
}

// parseDoneRef reads a stored doneWhen. ok is false for anything that is not
// exactly one of the accepted shapes.
func parseDoneRef(value string) (doneRef, bool) {
	if m := doneWhenGitHub.FindStringSubmatch(value); m != nil {
		if strings.Trim(m[2], ".") == "" {
			return doneRef{}, false
		}
		n, err := strconv.Atoi(m[4])
		if err != nil {
			return doneRef{}, false
		}
		kind := doneRefIssue
		if m[3] == "pull" {
			kind = doneRefPull
		}
		return doneRef{Kind: kind, GitHub: githubRef{Repo: githubRepo{Owner: m[1], Name: m[2]}, Number: n, Form: refFormURL}}, true
	}
	if doneWhenMemory.MatchString(value) {
		return doneRef{Kind: doneRefMemory, MemoryID: strings.ToLower(value)}, true
	}
	return doneRef{}, false
}

// doneVerdict is what one read of a reference says. State is the done state to
// stage when Done; otherwise Reason says why not, as a fixed word that is safe
// to report (never the reference, a title or content).
type doneVerdict struct {
	Done   bool
	State  string
	Reason string
}

// Why a reference is not done.
const (
	notDoneOpen           = "open"
	notDoneClosedUnmerged = "closed_unmerged"
	notDoneNotPlanned     = "not_planned"
	notDoneDuplicate      = "duplicate"
	notDoneNoReason       = "closed_without_reason"
	notDoneNotFound       = "not_found"
	notDoneWrongKind      = "kind_mismatch"
	notDoneSuperseded     = "superseded"
	notDoneNotResolved    = "not_resolved"
	notDoneUnknownType    = "unknown_type"
)

// githubDoneState maps one `gh api` read of repos/<o>/<r>/issues/<n> to done
// or not done (criterion 4). The issues endpoint serves pull requests too and
// carries pull_request.merged_at:
//   - a pull request is done when merged_at is set;
//   - an issue is done when it is closed with state_reason `completed`;
//   - everything else is not done: open, a pull request closed unmerged, an
//     issue closed as not_planned or duplicate or with no reason, a reference
//     GitHub does not have, and a reference whose URL kind (issues/pull)
//     disagrees with what GitHub says it is.
func githubDoneState(kind string, ev githubEvidence) doneVerdict {
	if ev.State == githubStateNotFound {
		return doneVerdict{Reason: notDoneNotFound}
	}
	switch kind {
	case doneRefPull:
		if ev.Type != "pull_request" {
			return doneVerdict{Reason: notDoneWrongKind}
		}
		if ev.MergedAt != nil {
			return doneVerdict{Done: true, State: doneStateMerged}
		}
		if ev.State == "closed" {
			return doneVerdict{Reason: notDoneClosedUnmerged}
		}
		return doneVerdict{Reason: notDoneOpen}
	case doneRefIssue:
		if ev.Type != "issue" {
			return doneVerdict{Reason: notDoneWrongKind}
		}
		if ev.State != "closed" {
			return doneVerdict{Reason: notDoneOpen}
		}
		switch {
		case ev.StateReason == nil:
			return doneVerdict{Reason: notDoneNoReason}
		case *ev.StateReason == "completed":
			return doneVerdict{Done: true, State: doneStateCompleted}
		case *ev.StateReason == "not_planned":
			return doneVerdict{Reason: notDoneNotPlanned}
		case *ev.StateReason == "duplicate":
			return doneVerdict{Reason: notDoneDuplicate}
		default:
			return doneVerdict{Reason: notDoneNoReason}
		}
	}
	return doneVerdict{Reason: notDoneUnknownType}
}

// memoryDoneState maps one GET /api/v1/memories/<id> to done or not done
// (criterion 4). The server reads the memory again before it stages anything
// and ignores this verdict; it only keeps the check from asking for what
// cannot be staged.
//   - a memory whose validity was closed by a revise (still active) is
//     superseded: not done, reported so the user can point doneWhen at the
//     successor;
//   - a commitment is done when its commitment status is `resolved`;
//   - a blocker is done when `resolve` archived it, which also closes its
//     validity (the archive route leaves validity open, and is not done);
//   - everything else is not done, an expired commitment included.
func memoryDoneState(m memoryDetail) doneVerdict {
	closed := m.ValidTo.Value != nil
	switch {
	// First, as on the server: a revised memory is superseded whatever it was.
	case closed && m.Status == "active":
		return doneVerdict{Reason: notDoneSuperseded}
	case m.MemoryType == "commitment" && m.CommitmentStatus == "resolved":
		return doneVerdict{Done: true, State: doneStateResolved}
	case m.MemoryType == "blocker" && m.Status == "archived" && closed:
		return doneVerdict{Done: true, State: doneStateResolved}
	case m.MemoryType != "commitment" && m.MemoryType != "blocker":
		return doneVerdict{Reason: notDoneUnknownType}
	}
	return doneVerdict{Reason: notDoneNotResolved}
}
