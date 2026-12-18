// SPDX-License-Identifier: Apache-2.0
package main

import (
	"context"
	"encoding/json"
	"io"
	"strings"
	"sync"
)

// `3ngram-hook commitments show <memoryId> [--expect-fingerprint F] [selector]`
// reads one commitment for the panel's detail view: the stored memory, its
// history and evidence. Isolation is decided by the FIRST request: the memory
// is read and checked against the selector, and a commitment outside it ends
// the operation with `outside_selector`, no topic or content, and no further
// request. Everything the history returns about OTHER memories (lineage nodes,
// edges, relationships) is kept only when that memory is inside the selector
// too; the rest is reduced to counts.

const (
	kindContextChanged  = "context_changed"
	kindOutsideSelector = "outside_selector"
)

// memoryDetail is GET /api/v1/memories/:id.
type memoryDetail struct {
	ID               string       `json:"id"`
	MemoryType       string       `json:"memoryType"`
	Topic            string       `json:"topic"`
	Content          string       `json:"content"`
	Scope            string       `json:"scope"`
	Project          jsonNullable `json:"project"`
	Status           string       `json:"status"`
	CommitmentStatus string       `json:"commitmentStatus"`
	DoneWhen         jsonNullable `json:"doneWhen"`
	Tags             []string     `json:"tags"`
	ValidFrom        string       `json:"validFrom"`
	ValidTo          jsonNullable `json:"validTo"`
	RecordedAt       string       `json:"recordedAt"`
}

// historyMemory is the identity-only memory shape the history route returns
// for the memory itself, lineage nodes and relationship partners.
type historyMemory struct {
	ID             string       `json:"id"`
	MemoryType     string       `json:"memoryType"`
	Topic          string       `json:"topic"`
	Project        jsonNullable `json:"project"`
	Scope          string       `json:"scope"`
	Status         string       `json:"status"`
	ValidTo        jsonNullable `json:"validTo"`
	RecordedAt     string       `json:"recordedAt"`
	IsCurrent      bool         `json:"isCurrent"`
	LifecycleState string       `json:"lifecycleState"`
}

type historyEdge struct {
	ID        string `json:"id"`
	FromID    string `json:"fromId"`
	ToID      string `json:"toId"`
	EdgeType  string `json:"edgeType"`
	CreatedBy string `json:"createdBy"`
	CreatedAt string `json:"createdAt"`
}

type historyRelationship struct {
	Memory historyMemory `json:"memory"`
	Edge   historyEdge   `json:"edge"`
}

type auditEvent struct {
	EventKind string `json:"eventKind"`
	ActorKind string `json:"actorKind"`
	CreatedAt string `json:"createdAt"`
}

// historyResponse is GET /api/v1/memories/:id/history. Event payloads are
// redacted by the server and not read here.
type historyResponse struct {
	Memory  historyMemory `json:"memory"`
	Lineage struct {
		Nodes     []historyMemory `json:"nodes"`
		Edges     []historyEdge   `json:"edges"`
		Truncated bool            `json:"truncated"`
	} `json:"lineage"`
	DirectRelationships struct {
		Predecessors []historyRelationship `json:"predecessors"`
		Successors   []historyRelationship `json:"successors"`
		Truncated    bool                  `json:"truncated"`
	} `json:"directRelationships"`
	AuditEvents     []auditEvent `json:"auditEvents"`
	EventsTruncated bool         `json:"eventsTruncated"`
	Sections        struct {
		Lineage string `json:"lineage"`
		Events  string `json:"events"`
	} `json:"sections"`
}

// commitmentDetail is the commitment as the detail view shows it. It is only
// ever built for a memory inside the selector.
type commitmentDetail struct {
	MemoryID         string  `json:"memoryId"`
	MemoryType       string  `json:"memoryType"`
	Topic            string  `json:"topic"`
	Content          string  `json:"content"`
	Scope            string  `json:"scope"`
	Project          *string `json:"project"`
	Filing           string  `json:"filing"`
	Status           string  `json:"status"`
	CommitmentStatus string  `json:"commitmentStatus,omitempty"`
	// DoneWhen is the commitment's explicit done-condition as stored, null
	// when none was set or when the server did not say (then `missing` lists
	// it).
	DoneWhen   *string  `json:"doneWhen"`
	Current    bool     `json:"current"`
	Tags       []string `json:"tags"`
	ValidFrom  string   `json:"validFrom"`
	ValidTo    *string  `json:"validTo"`
	RecordedAt string   `json:"recordedAt"`
}

// commitmentSource says what is known about where the commitment came from.
// The history read exposes the creating session run since #262
// (createdBySessionRunId), but the hook does not consume it yet, so Session is
// always null with that reason.
type commitmentSource struct {
	CreatedBy     *string `json:"createdBy"`
	CreatedAt     *string `json:"createdAt"`
	Session       *string `json:"session"`
	SessionReason string  `json:"sessionReason"`
}

type commitmentHistory struct {
	// lineageOK is false when the server could not read the lineage and
	// relationships; they are then empty and say nothing.
	lineageOK       bool
	Events          []auditEvent          `json:"events"`
	EventsTruncated bool                  `json:"eventsTruncated"`
	Lineage         []historyMemory       `json:"lineage"`
	Edges           []historyEdge         `json:"edges"`
	Relationships   []historyRelationship `json:"relationships"`
	// The two sections the server caps separately: lineage at 25 nodes and
	// 50 edges, direct relationships at 50.
	LineageTruncated       bool         `json:"lineageTruncated"`
	RelationshipsTruncated bool         `json:"relationshipsTruncated"`
	Hidden                 hiddenCounts `json:"hiddenOutsideSelector"`
}

// hiddenCounts is what redaction removed from the history: how many, never
// which. Proposals are counted in the evidence block instead.
type hiddenCounts struct {
	Nodes         int `json:"nodes"`
	Edges         int `json:"edges"`
	Relationships int `json:"relationships"`
}

// showCommitment runs the detail read under the operation's deadline in ctx.
func showCommitment(ctx context.Context, cfg readConfig, env commitmentsEnvelope, memoryID, expect string, gh githubOptions, stderr io.Writer) commitmentsEnvelope {
	memoryURL, err := validateShowRequest(cfg, env.Context, memoryID, expect)
	if err != nil {
		return failEnvelope(env, err)
	}
	sel := env.Context.Requested
	memory, filing, err := fetchCommitmentMemory(ctx, cfg, memoryURL, memoryID, sel, stderr)
	if err != nil {
		return failEnvelope(env, err)
	}
	memoryID = memory.ID
	historyURL, _ := memoryPath(memoryID, "/history")
	history, historyErr, proposals, proposalsErr := fetchHistoryAndProposals(ctx, cfg, historyURL, memoryID)

	env.Commitment = buildCommitmentDetail(memory, filing)
	env.Source = &commitmentSource{SessionReason: "not_exposed"}
	visible := applyShowHistory(&env, memoryID, history, historyErr, sel, stderr)

	env.Evidence = collectEvidence(ctx, cfg, memoryID, sel, env.History, visible, proposals, proposalsErr, stderr)
	if gh.enabled {
		attachGitHubEvidence(ctx, memory, filing, sel, gh, env.Evidence)
	}
	env.Partial = append(env.Partial, env.Evidence.partial...)
	env.Missing = []string{"owner", "sourceSession", "resolveReason"}
	// A server older than issue #662, or a memory without a commitment row,
	// does not say: that is unknown, not "none".
	if !memory.DoneWhen.Present {
		env.Missing = append(env.Missing, "doneWhen")
	}
	env.OK = true
	return env
}

func validateShowRequest(cfg readConfig, reqCtx commitmentsContext, memoryID, expect string) (string, *readError) {
	if cfg.key == "" {
		return "", &readError{Kind: kindNoKey, Route: "config"}
	}
	if selErr := validateCommitmentsSelector(reqCtx); selErr != nil {
		return "", selErr
	}
	memoryURL, okID := memoryPath(memoryID, "")
	// Compared first, before any request: a detail asked for under a context
	// that has since changed is refused without reading anything.
	if expect != "" && expect != reqCtx.Fingerprint {
		return "", &readError{Kind: kindContextChanged, Route: "context"}
	}
	if !okID {
		return "", &readError{Kind: kindUsage, Route: "args", Hint: "show needs a memory id"}
	}
	return memoryURL, nil
}

func fetchCommitmentMemory(ctx context.Context, cfg readConfig, memoryURL, memoryID string, sel briefingSelector, stderr io.Writer) (memoryDetail, string, *readError) {
	var memoryRaw json.RawMessage
	if err := apiGet(ctx, cfg, "memory", memoryURL, &memoryRaw); err != nil {
		logReadFailure(stderr, err)
		return memoryDetail{}, "", err
	}
	// An answer missing a field the detail shows is not this memory: it would
	// come back with blank timestamps or a false "no longer current".
	var memory memoryDetail
	if json.Unmarshal(memoryRaw, &memory) != nil || !hasFields(memoryRaw, memoryDetailFields, memoryDetailNullable) {
		return memoryDetail{}, "", &readError{Kind: kindBadResponse, Route: "memory", Hint: "memory fields missing"}
	}
	// From here on the id is the server's own spelling of it. The requested
	// one may differ in case (uuid matching ignores it), and every later
	// comparison, against history and proposal ids, uses the server's form.
	if !strings.EqualFold(memory.ID, memoryID) {
		return memoryDetail{}, "", &readError{Kind: kindBadResponse, Route: "memory", Hint: "the server answered for another id"}
	}
	if !memory.ValidTo.Present {
		return memoryDetail{}, "", &readError{Kind: kindBadResponse, Route: "memory", Hint: "validTo missing"}
	}
	inside, filing := memoryInSelector(memory.Scope, memory.Project, sel)
	if !inside || memory.MemoryType != "commitment" {
		return memoryDetail{}, "", &readError{Kind: kindOutsideSelector, Route: "memory"}
	}
	return memory, filing, nil
}

func fetchHistoryAndProposals(ctx context.Context, cfg readConfig, historyURL, memoryID string) (historyResponse, *readError, proposalsResponse, *readError) {
	var history historyResponse
	var historyRaw json.RawMessage
	var proposals proposalsResponse
	var historyErr, proposalsErr *readError
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		if historyErr = apiGet(ctx, cfg, "history", historyURL, &historyRaw); historyErr == nil {
			history, historyErr = decodeHistory(historyRaw, memoryID)
		}
	}()
	go func() {
		defer wg.Done()
		proposalsErr = apiGet(ctx, cfg, "proposals", proposalsQuery(), &proposals)
	}()
	wg.Wait()
	// A proposals answer without its list describes nothing about this
	// commitment (decodeHistory holds the history answer to the same rule).
	if proposalsErr == nil && (proposals.Proposals == nil || !proposalsComplete(*proposals.Proposals)) {
		proposalsErr = &readError{Kind: kindBadResponse, Route: "proposals"}
	}
	return history, historyErr, proposals, proposalsErr
}

func buildCommitmentDetail(memory memoryDetail, filing string) *commitmentDetail {
	if memory.Tags == nil {
		memory.Tags = []string{}
	}
	return &commitmentDetail{
		MemoryID: memory.ID, MemoryType: memory.MemoryType, Topic: memory.Topic, Content: memory.Content,
		Scope: memory.Scope, Project: memory.Project.Value, Filing: filing, Status: memory.Status,
		CommitmentStatus: memory.CommitmentStatus, DoneWhen: memory.DoneWhen.Value,
		Current: memory.ValidTo.Value == nil && memory.Status == "active",
		Tags:    memory.Tags, ValidFrom: memory.ValidFrom, ValidTo: memory.ValidTo.Value, RecordedAt: memory.RecordedAt,
	}
}

func applyShowHistory(env *commitmentsEnvelope, memoryID string, history historyResponse, historyErr *readError, sel briefingSelector, stderr io.Writer) map[string]bool {
	if historyErr != nil {
		logReadFailure(stderr, historyErr)
		env.Partial = append(env.Partial, partialPart{Part: "history", Reason: historyErr.Kind})
		return map[string]bool{memoryID: true}
	}
	var visible map[string]bool
	env.History, visible = redactHistory(memoryID, history, sel)
	env.Source.CreatedBy, env.Source.CreatedAt = creationOf(history.AuditEvents)
	env.Partial = append(env.Partial, historySectionParts(history)...)
	return visible
}

func attachGitHubEvidence(ctx context.Context, memory memoryDetail, filing string, sel briefingSelector, gh githubOptions, ev *commitmentEvidence) {
	// Topic and content are scanned apart, so the end of one field never
	// changes how the start of the other reads.
	bare := bareRepoFor(gh.remote, filing, sel)
	refs, window := capRefs([]refScan{extractGitHubRefs(memory.Topic, bare), extractGitHubRefs(memory.Content, bare)})
	found, failure, checked := githubBatch(ctx, refs)
	window.Checked = checked
	ev.GitHub = sortedEvidence(refs, found)
	ev.Inspected.GitHub = &window
	ev.partial = append(ev.partial, githubParts(window, failure)...)
	ev.decideVerdict()
}
