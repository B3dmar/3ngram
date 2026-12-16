// SPDX-License-Identifier: Apache-2.0
package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"
)

// `3ngram-hook commitments check` (issue #662, criterion 8): the local evidence
// check. One read lists the user's open and waiting commitments that have a
// doneWhen, oldest updatedAt first, at most 25; GitHub references are read
// with the user's own `gh` (GET only, host pinned, as commitments_github.go
// does), memory references with one GET each, and every reference found done
// is staged as an evidence resolution proposal (evidence_stage.go). Nothing
// resolves: the owner reviews each proposal.
//
// Each reference is read at most once in 24 hours: what it said is remembered
// in $XDG_CACHE_HOME/3ngram/commitment-checks.json (default ~/.cache/...), and
// every commitment naming a done reference is staged once a day from that one
// observation. The file also keeps the read's cursor, so a later run reads the
// commitments after this page. A lock beside it lets one run at a time load,
// check and save; a run that finds it held checks nothing. Every call has a
// timeout. A failure (gh missing or signed out, a rate limit, the network) is
// reported on stderr, stages nothing for what it stopped, and the command
// still exits 0.
//
// Hard rule 6: stderr and the stdout summary carry ids, kinds and counts only,
// never a reference, a title or content. The cache stores a hash of each
// reference, not the reference.

const (
	doneWhenCheckRoute = "/api/v1/commitments/done-when"
	checkInterval      = 24 * time.Hour
	checkDeadline      = 2 * time.Minute
	checkCallTimeout   = 15 * time.Second
	checkCacheVersion  = 1
	checkCacheFile     = "commitment-checks.json"
	checkLockFile      = "commitment-checks.lock"
	checkLockWait      = 2 * time.Second
	// The staging route takes at most millisecond precision.
	observedAtLayout    = "2006-01-02T15:04:05.000Z"
	checkStderrPrefix   = "3ngram-hook: commitments check: "
	notDoneUnrecognised = "unrecognised_reference"
)

// doneWhenCheckPage is GET /api/v1/commitments/done-when.
type doneWhenCheckPage struct {
	Commitments []struct {
		ID       string `json:"id"`
		MemoryID string `json:"memoryId"`
		Status   string `json:"status"`
		DoneWhen string `json:"doneWhen"`
	} `json:"commitments"`
	HasMore    bool    `json:"hasMore"`
	NextCursor *string `json:"nextCursor"`
}

// checkCache is the on-disk state, one entry per backend and credential, so
// two accounts on one machine never share a cursor or a check time.
type checkCache struct {
	Version  int                      `json:"version"`
	Accounts map[string]*checkAccount `json:"accounts"`
}

type checkAccount struct {
	Cursor *string `json:"cursor"`
	// What each reference said when it was last read, by reference hash.
	Observed map[string]checkObservation `json:"observed"`
	// When each (commitment, reference) was last answered by the staging
	// route, by hash, so a commitment is staged once a day, not once per
	// reference.
	Staged map[string]string `json:"staged"`
}

type checkObservation struct {
	At    string `json:"at"`
	Done  bool   `json:"done"`
	State string `json:"state,omitempty"`
}

// checkSummary is the one stdout line: counts only.
type checkSummary struct {
	Read     int  `json:"read"`
	Cached   int  `json:"cached"`
	NotDone  int  `json:"notDone"`
	Staged   int  `json:"staged"`
	Pending  int  `json:"pending"`
	Decided  int  `json:"decided"`
	Refused  int  `json:"refused"`
	Deferred int  `json:"deferred"`
	Failed   int  `json:"failed"`
	HasMore  bool `json:"hasMore"`
}

func runCommitmentsCheck(args []string) int {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer stop()
	return commitmentsCheckMain(ctx, args, os.Stdout, os.Stderr, time.Now)
}

// commitmentsCheckMain is runCommitmentsCheck with every dependency injected.
func commitmentsCheckMain(parent context.Context, args []string, stdout, stderr io.Writer, now func() time.Time) int {
	fs := flag.NewFlagSet("commitments check", flag.ContinueOnError)
	fs.SetOutput(stderr)
	if err := fs.Parse(args); err != nil || fs.NArg() > 0 {
		fmt.Fprintln(stderr, "usage: 3ngram-hook commitments check")
		return 2
	}
	ctx, cancel := context.WithTimeout(parent, checkDeadline)
	defer cancel()
	cfg, ok := resolveReadConfigCtx(ctx)
	if !ok || cfg.key == "" {
		fmt.Fprintln(stderr, checkStderrPrefix+"no API key; nothing checked")
		writeCheckSummary(stdout, checkSummary{})
		return 0
	}
	path, pathOK := checkCachePath()
	if pathOK {
		unlock, locked := lockCheckCache(ctx, path)
		if !locked {
			fmt.Fprintln(stderr, checkStderrPrefix+"another check is running; nothing checked")
			writeCheckSummary(stdout, checkSummary{})
			return 0
		}
		defer unlock()
	}
	cache := loadCheckCache(path)
	account := cache.account(apiHost(cfg.base) + " " + credentialHash(cfg.key))
	summary := checkCommitments(ctx, cfg, account, now, stderr)
	account.prune(now())
	if pathOK {
		if err := saveCheckCache(path, cache); err != nil {
			fmt.Fprintln(stderr, checkStderrPrefix+"cache not saved")
		}
	}
	writeCheckSummary(stdout, summary)
	return 0
}

func writeCheckSummary(w io.Writer, s checkSummary) {
	data, _ := json.Marshal(s)
	fmt.Fprintln(w, string(data))
}

// checkCommitments runs one check over one page. It reads the page, checks
// each reference not checked in the last 24 hours, stages each done one, and
// moves the account's cursor on unless the 3ngram API itself failed.
func checkCommitments(ctx context.Context, cfg readConfig, account *checkAccount, now func() time.Time, stderr io.Writer) checkSummary {
	var summary checkSummary
	path := doneWhenCheckRoute
	if account.Cursor != nil {
		path += "?cursor=" + url.QueryEscape(*account.Cursor)
	}
	var page doneWhenCheckPage
	readCtx, cancel := context.WithTimeout(ctx, checkCallTimeout)
	rerr := apiGet(readCtx, cfg, "done-when", path, &page)
	cancel()
	if rerr != nil {
		logCheckFailure(stderr, rerr)
		summary.Failed++
		// A cursor the server refuses is dropped, so the next run starts over.
		if rerr.Kind == kindBadRequest && account.Cursor != nil {
			account.Cursor = nil
		}
		return summary
	}
	summary.Read, summary.HasMore = len(page.Commitments), page.HasMore

	githubStopped, apiStopped, retryPage := false, false, false
	for _, c := range page.Commitments {
		if apiStopped {
			summary.Deferred++
			continue
		}
		refKey := hashKey(c.DoneWhen)
		obs, fresh := account.observation(refKey, now())
		if !fresh {
			ref, ok := parseDoneRef(c.DoneWhen)
			var verdict doneVerdict
			var failure *readError
			switch {
			case !ok:
				fmt.Fprintf(stderr, "%scommitment %s: %s\n", checkStderrPrefix, c.MemoryID, notDoneUnrecognised)
			case ref.Kind == doneRefMemory:
				verdict, failure = checkMemoryReference(ctx, cfg, ref.MemoryID)
			case githubStopped:
				summary.Deferred++
				continue
			default:
				verdict, failure = checkGitHubReference(ctx, ref)
				if failure != nil && batchFatal(failure.Kind) {
					githubStopped = true
				}
			}
			if failure != nil {
				logCheckFailure(stderr, failure)
				summary.Failed++
				if failure.Route != "github" && checkStopsRun(failure.Kind) {
					apiStopped = true
				}
				if checkRetryable(failure.Kind) {
					retryPage = true
				}
				continue
			}
			if verdict.Reason == notDoneSuperseded {
				fmt.Fprintf(stderr, "%scommitment %s: done-when memory superseded; point doneWhen at its successor\n", checkStderrPrefix, c.MemoryID)
			}
			obs = checkObservation{At: now().UTC().Format(observedAtLayout), Done: verdict.Done, State: verdict.State}
			account.Observed[refKey] = obs
		}
		if !obs.Done {
			if fresh {
				summary.Cached++
			} else {
				summary.NotDone++
			}
			continue
		}
		stagedKey := hashKey(c.MemoryID + " " + c.DoneWhen)
		if within(account.Staged[stagedKey], now()) {
			summary.Cached++
			continue
		}
		stageCtx, cancel := context.WithTimeout(ctx, checkCallTimeout)
		outcome, serr := stageEvidence(stageCtx, cfg, stageBody{
			MemoryID:      c.MemoryID,
			Reference:     c.DoneWhen,
			ObservedState: obs.State,
			// When the reference was read, which a reused observation keeps.
			ObservedAt: obs.At,
		})
		cancel()
		if serr != nil {
			logCheckFailure(stderr, serr)
			summary.Failed++
			if checkStopsRun(serr.Kind) {
				apiStopped = true
			}
			if checkRetryable(serr.Kind) {
				retryPage = true
			}
			continue
		}
		switch outcome {
		case stageStaged:
			summary.Staged++
		case stagePending:
			summary.Pending++
		case stageDecided:
			summary.Decided++
		case stageRefused:
			fmt.Fprintf(stderr, "%scommitment %s: staging refused\n", checkStderrPrefix, c.MemoryID)
			summary.Refused++
		}
		account.Staged[stagedKey] = now().UTC().Format(time.RFC3339)
	}
	// A page with work a retry could finish is read again next run; otherwise
	// the walk moves on. A signed-out or missing gh is not retried here: it
	// needs the user, and the walk comes back to those references.
	if !apiStopped && !retryPage {
		account.Cursor = page.NextCursor
	}
	return summary
}

// checkRetryable is a failure the next run may not meet.
func checkRetryable(kind string) bool {
	switch kind {
	case kindRateLimited, kindTimeout, kindCancelled, kindUnavailable, kindHistoryUnavailable:
		return true
	}
	return false
}

// checkStopsRun is a 3ngram API failure every later call would hit too.
func checkStopsRun(kind string) bool {
	switch kind {
	case kindAuth, kindUnavailable, kindTimeout, kindCancelled, kindRateLimited:
		return true
	}
	return false
}

func checkGitHubReference(ctx context.Context, ref doneRef) (doneVerdict, *readError) {
	callCtx, cancel := context.WithTimeout(ctx, checkCallTimeout)
	defer cancel()
	ev, failure := githubLookup(callCtx, ref.GitHub)
	if failure != nil {
		return doneVerdict{}, failure
	}
	return githubDoneState(ref.Kind, ev), nil
}

func checkMemoryReference(ctx context.Context, cfg readConfig, memoryID string) (doneVerdict, *readError) {
	path, ok := memoryPath(memoryID, "")
	if !ok {
		return doneVerdict{Reason: notDoneUnrecognised}, nil
	}
	callCtx, cancel := context.WithTimeout(ctx, checkCallTimeout)
	defer cancel()
	var memory memoryDetail
	if failure := apiGet(callCtx, cfg, "memory", path, &memory); failure != nil {
		if failure.Kind == kindNotFound {
			return doneVerdict{Reason: notDoneNotFound}, nil
		}
		return doneVerdict{}, failure
	}
	verdict := memoryDoneState(memory)
	if !verdict.Done || memory.MemoryType != "blocker" {
		return verdict, nil
	}
	// An archived blocker with closed validity was either archived by
	// `resolve` (done) or archived and then revised (superseded). The detail
	// cannot tell them apart; its history can: a supersedes or updates
	// successor means revised.
	historyPath, _ := memoryPath(memoryID, "/history")
	var history memoryHistorySuccessors
	if failure := apiGet(callCtx, cfg, "memory", historyPath, &history); failure != nil {
		return doneVerdict{}, failure
	}
	d := history.DirectRelationships
	if d == nil || d.Successors == nil || d.Truncated == nil {
		return doneVerdict{}, &readError{Kind: kindBadResponse, Route: "memory"}
	}
	// A revising successor in view settles it, even in a partial list.
	for _, rel := range *d.Successors {
		if rel.Edge.EdgeType == "supersedes" || rel.Edge.EdgeType == "updates" {
			return doneVerdict{Reason: notDoneSuperseded}, nil
		}
	}
	// Done needs the whole list: an unavailable lineage section comes back
	// empty, and a truncated list can leave the revising edge out.
	if history.Sections != nil && history.Sections.Lineage != "ok" {
		return doneVerdict{}, &readError{Kind: kindHistoryUnavailable, Route: "memory"}
	}
	if *d.Truncated {
		return doneVerdict{}, &readError{Kind: kindHistoryTruncated, Route: "memory"}
	}
	return verdict, nil
}

// memoryHistorySuccessors is the part of GET /api/v1/memories/:id/history the
// check reads: the edge types of the memory's direct successors, whether that
// list is complete, and whether the lineage section loaded (an older server
// that omits sections means every section loaded).
type memoryHistorySuccessors struct {
	DirectRelationships *struct {
		Successors *[]struct {
			Edge struct {
				EdgeType string `json:"edgeType"`
			} `json:"edge"`
		} `json:"successors"`
		Truncated *bool `json:"truncated"`
	} `json:"directRelationships"`
	Sections *struct {
		Lineage string `json:"lineage"`
	} `json:"sections"`
}

// A blocker's history that cannot show whether it was revised. Unavailable is
// a load failure the next run may not meet; truncated is the list's bound and
// will not change, so it does not hold the walk.
const (
	kindHistoryUnavailable = "history_unavailable"
	kindHistoryTruncated   = "history_truncated"
)

// logCheckFailure is one stderr line: where it failed, the kind and the status.
func logCheckFailure(stderr io.Writer, e *readError) {
	fmt.Fprintf(stderr, "%s%s\n", checkStderrPrefix, e.Error())
}

// hashKey is a cache key: a hash, so the cache file never holds a reference.
func hashKey(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:16])
}

// within reports whether an RFC 3339 time is less than a day before now.
func within(at string, now time.Time) bool {
	t, err := time.Parse(time.RFC3339, at)
	return err == nil && now.Sub(t) < checkInterval && !t.After(now)
}

// observation is a reference's last read, if it was less than a day ago.
func (a *checkAccount) observation(key string, now time.Time) (checkObservation, bool) {
	obs, ok := a.Observed[key]
	return obs, ok && within(obs.At, now)
}

func (c *checkCache) account(key string) *checkAccount {
	if c.Accounts == nil {
		c.Accounts = map[string]*checkAccount{}
	}
	sum := sha256.Sum256([]byte(key))
	id := hex.EncodeToString(sum[:16])
	a := c.Accounts[id]
	if a == nil {
		a = &checkAccount{}
		c.Accounts[id] = a
	}
	if a.Observed == nil {
		a.Observed = map[string]checkObservation{}
	}
	if a.Staged == nil {
		a.Staged = map[string]string{}
	}
	return a
}

// prune drops entries older than a day, so the file stays small.
func (a *checkAccount) prune(now time.Time) {
	for key, obs := range a.Observed {
		if !within(obs.At, now) {
			delete(a.Observed, key)
		}
	}
	for key, at := range a.Staged {
		if !within(at, now) {
			delete(a.Staged, key)
		}
	}
}

// lockCheckCache takes an exclusive lock on a file beside the cache, so two
// runs (two sessions starting together) never check the same references or
// overwrite each other's cache. It waits at most checkLockWait; a run that
// cannot take it checks nothing, since the other run is doing the work.
func lockCheckCache(ctx context.Context, cachePath string) (func(), bool) {
	if err := os.MkdirAll(filepath.Dir(cachePath), 0o700); err != nil {
		return nil, false
	}
	f, err := os.OpenFile(filepath.Join(filepath.Dir(cachePath), checkLockFile), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, false
	}
	deadline := time.Now().Add(checkLockWait)
	for {
		if syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) == nil {
			return func() {
				_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
				_ = f.Close()
			}, true
		}
		if time.Now().After(deadline) || ctx.Err() != nil {
			_ = f.Close()
			return nil, false
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// checkCachePath is $XDG_CACHE_HOME/3ngram/commitment-checks.json, or
// ~/.cache/3ngram/commitment-checks.json. ok is false when neither is known;
// the check still runs, but checks everything and keeps no cursor.
func checkCachePath() (string, bool) {
	if dir := os.Getenv("XDG_CACHE_HOME"); dir != "" && filepath.IsAbs(dir) {
		return filepath.Join(dir, "3ngram", checkCacheFile), true
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		return filepath.Join(home, ".cache", "3ngram", checkCacheFile), true
	}
	return "", false
}

// loadCheckCache reads the cache. A missing, unreadable or unknown-version file
// is an empty cache: the worst case is checking again.
func loadCheckCache(path string) *checkCache {
	empty := &checkCache{Version: checkCacheVersion}
	if path == "" {
		return empty
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return empty
	}
	var cache checkCache
	if json.Unmarshal(data, &cache) != nil || cache.Version != checkCacheVersion {
		return empty
	}
	return &cache
}

// saveCheckCache writes the cache through a temporary file and a rename, so a
// run killed mid-write leaves the previous file, never a torn one. The
// directory is the user's alone.
func saveCheckCache(path string, cache *checkCache) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	data, err := json.Marshal(cache)
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), checkCacheFile+".*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}
