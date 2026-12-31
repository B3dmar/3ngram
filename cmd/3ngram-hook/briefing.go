// SPDX-License-Identifier: Apache-2.0
package main

import (
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

// briefingResponse mirrors packages/schema/src/mcp.ts briefingToolOutputSchema —
// the rich shape returned by GET /api/v1/briefing. The hook never redefines the
// contract; it consumes the fields it renders and ignores the rest. No section
// carries memory content (that is the handoff tool's job).
type briefingResponse struct {
	Selector        briefingSelector  `json:"selector"`
	Mode            string            `json:"mode"`
	GeneratedAt     string            `json:"generatedAt"`
	Commitments     commitmentSection `json:"commitments"`
	Overdue         commitmentSection `json:"overdue"`
	Blockers        memorySection     `json:"blockers"`
	StaleCandidates memorySection     `json:"staleCandidates"`
	RecentDecisions memorySection     `json:"recentDecisions"`
	Preferences     memorySection     `json:"preferences"`
}

// briefingSelector is both an ARGUMENT and an ECHO: the hook sends its
// requested selector to the briefing GET and reads back the EFFECTIVE one (a
// tenant retrieval policy may narrow `all` to a scope), which is what the
// session row must record. IncludeUnscoped is a pointer so the `scope_project`
// variant round-trips without the other variants gaining a phantom `false`.
type briefingSelector struct {
	Kind            string `json:"kind"`
	Scope           string `json:"scope,omitempty"`
	Project         string `json:"project,omitempty"`
	IncludeUnscoped *bool  `json:"includeUnscoped,omitempty"`
}

type commitmentSection struct {
	Count int                  `json:"count"`
	Items []briefingCommitment `json:"items"`
	// HasMore is the server's explicit truncation signal (count > items).
	HasMore bool `json:"hasMore"`
}

type memorySection struct {
	Count int                  `json:"count"`
	Items []briefingMemoryItem `json:"items"`
}

type briefingCommitment struct {
	ID       string `json:"id"`
	MemoryID string `json:"memoryId"`
	Topic    string `json:"topic"`
	Status   string `json:"status"`
	DueAt    string `json:"dueAt"`
	Overdue  bool   `json:"overdue"`
}

type briefingMemoryItem struct {
	ID         string `json:"id"`
	MemoryType string `json:"memoryType"`
	Topic      string `json:"topic"`
	Scope      string `json:"scope"`
	Project    string `json:"project"`
	RecordedAt string `json:"recordedAt"`
	UpdatedAt  string `json:"updatedAt"`
}

// sessionStartInput is the SessionStart envelope Claude Code and Codex both
// send on stdin. `source` is the matcher that fired
// (startup|resume|clear|compact).
type sessionStartInput struct {
	SessionID string `json:"session_id"`
	Source    string `json:"source"`
}

// runBriefing is the SessionStart hook. It fetches a single orientation briefing
// from GET /api/v1/briefing (replacing the old 4× dashboard reads), renders it
// as a compact markdown summary on stdout, and drives the session-lifecycle row
// (docs/concepts/session-continuity.mdx layer 1, the `source` table). Pure
// context — unavailable hook identity permits verified MCP writes only with
// explicit no-attribution support; older servers still defer those writes.
func runBriefing(args []string) int {
	cwd, _ := os.Getwd()
	project := deriveProject(cwd)
	if project == "" {
		project = "unknown"
	}

	// Skip the auto-pull and session lifecycle for Task-dispatched sub-agents
	// (which inherit the main worktree cwd) and secondary worktrees, while still
	// emitting the no-run fallback instruction on SessionStart events (#745).
	suppressed := hookSuppressed(cwd)
	var cfg readConfig
	if !suppressed {
		cfg = resolveReadConfig()
	}
	if suppressed || cfg.key == "" {
		// Manual calls without a key or from suppressed sessions must not wait
		// on a terminal for hook JSON.
		if info, err := os.Stdin.Stat(); err == nil && info.Mode()&os.ModeCharDevice != 0 {
			return 0
		}
	}

	// Tolerant: a harness that sends no stdin (or a manual invocation) still gets
	// the briefing, just without the lifecycle row — the natural key needs a
	// session id nothing else can supply.
	var input sessionStartInput
	_ = json.NewDecoder(os.Stdin).Decode(&input)

	if suppressed || cfg.key == "" {
		if strings.TrimSpace(input.SessionID) != "" {
			fmt.Println(sessionRunInstruction("", ""))
		}
		return 0
	}

	cfg.started = time.Now()
	// Read identity alongside the briefing, under the same credential. Await it
	// before returning; a failed read must never leave an unbound run id behind.
	account := make(chan string, 1)
	go func() { account <- sessionAccountID(cfg, input.SessionID) }()
	requested := deriveBriefingSelector(project)
	rendered, delta := cfg.deltaOnly(input, args, requested)
	if !delta {
		rendered = cfg.fetchBriefing(project, requested, envInt("BRIEFING_MAX_TOKENS", 2000)*4)
	}

	// A FAILED briefing does not skip the lifecycle. The session still needs its
	// row, its lease and a sessionRunId — the Stop heartbeat deliberately never
	// creates a missing row, so skipping here would leave the whole session
	// unattributed because one read went wrong.
	output := rendered.text
	runID := cfg.runSessionStart(input, args, project, rendered.selector, rendered.stamp())
	accountID := <-account
	if strings.TrimSpace(input.SessionID) != "" {
		// Appended AFTER the truncation so the run id can never be the thing the
		// budget cuts off.
		output += sessionRunInstruction(runID, accountID)
	}

	fmt.Println(output)
	// After the briefing is written: the evidence check runs on its own and
	// never changes what the briefing printed or returns (#662).
	startCommitmentsCheck()
	return 0
}

// briefingRender is what SessionStart has to work with after the read: the text
// to inject, the commitments that survived local truncation, and the EFFECTIVE
// selector the server echoed.
type briefingRender struct {
	text     string
	briefed  []briefedMemory
	watched  []watchedMemory
	selector briefingSelector
	// delivered is false when no briefing reached the agent at all (the GET
	// failed, or its body did not parse).
	delivered bool
}

// stamp returns what the open body records: the survivors when a briefing was
// delivered — EMPTY arrays included, because a briefing that surfaced nothing is
// still a delivery — and nil when none was, so the keys are omitted and the
// server does not stamp `briefing_delivered_at` for a delivery that never
// happened.
func (r briefingRender) stamp() sessionStamp {
	if !r.delivered {
		return sessionStamp{}
	}
	return sessionStamp{briefed: &r.briefed, watched: &r.watched}
}

// deltaOnly answers a `resume` or `compact` with what changed since the session
// was briefed. ok is false when a full briefing is needed instead: any other
// source, an unknown session, or one the server holds no watermark for.
//
// A FAILED read does not fall back to the briefing. The session still holds the
// one it started with, and a slow server would only make the hook time out. It
// says that it could not check, so silence always means "nothing changed".
func (cfg readConfig) deltaOnly(input sessionStartInput, args []string, selector briefingSelector) (render briefingRender, ok bool) {
	sessionID := strings.TrimSpace(input.SessionID)
	source := strings.TrimSpace(input.Source)
	if sessionID == "" || (source != "resume" && source != "compact") {
		return render, false
	}
	resp, outcome := cfg.sessionChanges(agentSessionKey{Agent: deriveAgent(args), SessionID: sessionID})
	render.selector = selector
	switch outcome {
	case changesTracked:
		render.text = renderChanges(resp)
	case changesFailed:
		render.text = "3ngram: could not check whether the memories in your briefing changed. Run `briefing` before relying on them.\n"
	default:
		return render, false
	}
	return render, true
}

// fetchBriefing reads, renders and locally truncates the briefing. Every
// failure path returns the fallback line rather than nothing: the caller prints
// what it gets and opens the session either way.
func (cfg readConfig) fetchBriefing(project string, requested briefingSelector, maxChars int) briefingRender {
	out := briefingRender{
		text:     fmt.Sprintf("3ngram: Run /briefing for %s context (recent decisions, blockers, commitments)", project),
		briefed:  []briefedMemory{},
		watched:  []watchedMemory{},
		selector: requested,
	}

	body, status, err := cfg.request("GET", "/api/v1/briefing"+buildBriefingQuery(requested), nil, 5*time.Second)
	if err != nil || status >= 400 {
		logSessionFailure("briefing", status, err)
		return out
	}

	var resp briefingResponse
	if err := json.Unmarshal(body, &resp); err != nil {
		logSessionFailure("briefing", status, err)
		return out
	}
	out.delivered = true
	// The EFFECTIVE selector, not the requested one: a tenant retrieval policy
	// can narrow `kind=all` to its default scope, and the row must record the
	// lens the agent actually read through.
	if resp.Selector.Kind != "" {
		out.selector = resp.Selector
	}

	total := resp.Commitments.Count + resp.Overdue.Count + resp.Blockers.Count +
		resp.StaleCandidates.Count + resp.RecentDecisions.Count + resp.Preferences.Count
	if total == 0 {
		return out
	}

	text, rows, watched := renderBriefing(&resp, project)
	// THE STAMP IS WHAT SURVIVED THE CUT, not what the GET returned — otherwise
	// briefed_memories records commitments the agent never read.
	cut := len(text)
	if len(text) > maxChars+200 {
		cut = runeSafeCut(text, maxChars)
		text = text[:cut] + "..."
	}
	out.text = text
	out.briefed = survivingBriefed(rows, cut)
	out.watched = survivingWatched(watched, cut)
	return out
}

// sessionProbeTimeout bounds the heartbeat SessionStart uses to ask about a row.
// SessionStart is registered with a 10s hook timeout, and the briefing GET has
// already spent up to 5s of it, so the probe and any follow-up open must fit
// what is left with room to spare.
const sessionProbeTimeout = 2 * time.Second

// runSessionStart resolves the SessionStart `source` against the session row and
// returns the sessionRunId to inject, or "" when there is none to inject.
//
// | source  | call                                                              |
// |---------|-------------------------------------------------------------------|
// | startup | POST /open source=startup, carrying the surviving briefed rows    |
// | resume  | POST /open source=resume — epoch + 1, reopen. Carries rows only   |
// |         | after a fallback briefing; the server ignores them on a known row |
// |         | except to fill a missing watermark                                |
// | compact | POST /heartbeat — NOT an open, NOT a restamp (see below)          |
// | clear   | POST /heartbeat, then 404 -> open source=startup; 200 -> done     |
//
// COMPACT is a heartbeat because that is the least-side-effect shipped call that
// returns a sessionRunId for a natural key. Compaction discards the
// model-mediated id with the context, so the id MUST be re-injected; but compact
// is "not an open, not a restamp — same row, same briefing stamp", and there is
// no natural-key GET on the session row. On a live row a heartbeat leaves the
// epoch and every briefing field untouched and only floors `last_seen_at`, which
// SessionStart is explicitly allowed to do. A source=resume open would have bumped
// the epoch for an activation that never happened.
//
// CLEAR is the conditional the page asks for — "startup of a new conversation if
// the harness mints a new session_id; otherwise same as resume" — decided by
// asking the SERVER rather than by keeping local state. A 404 means the harness
// minted a new conversation id, so it opens as `startup`. A 200 means the id was
// reused, and the probe has ALREADY done what resume was wanted for: it returned
// the sessionRunId and floored the lease. Posting a second `source=resume` open
// would spend another round trip and, on a row the probe just resurrected, bump
// `activation_epoch` a SECOND time. The deviation from a literal resume is that a
// clear on a LIVE row no longer bumps the epoch — which fences nothing, because
// no closer claim can exist against a row whose lease is still live.
//
// Any OTHER probe answer (timeout, 401, 5xx, malformed body) is not an existence
// answer. It degrades exactly like a failed open: deliver the briefing, skip the
// lifecycle, log one line. Guessing `startup` there would 409 against a live row
// whose stored params differ and cost the session its reinjection outright.
func (cfg readConfig) runSessionStart(input sessionStartInput, args []string, project string, selector briefingSelector, stamp sessionStamp) string {
	sessionID := strings.TrimSpace(input.SessionID)
	if sessionID == "" {
		return ""
	}
	key := agentSessionKey{Agent: deriveAgent(args), SessionID: sessionID}

	switch strings.TrimSpace(input.Source) {
	case "compact":
		return cfg.sessionHeartbeat(key, sessionProbeTimeout).sessionRunID
	case "resume":
		return cfg.sessionOpen(key, "resume", project, selector, stamp)
	case "clear":
		switch probe := cfg.sessionHeartbeat(key, sessionProbeTimeout); probe.outcome {
		case heartbeatOK:
			return probe.sessionRunID
		case heartbeatNoRow:
			return cfg.sessionOpen(key, "startup", project, selector, stamp)
		default:
			return ""
		}
	default:
		return cfg.sessionOpen(key, "startup", project, selector, stamp)
	}
}

// deriveBriefingSelector picks the no-firehose selector for the hook's context.
// Precedence: explicit THREENGRAM_BRIEFING_KIND override → a resolved project →
// the `all` fallback. A `scope` kind reads THREENGRAM_SCOPE; a `project` kind
// uses the derived project.
func deriveBriefingSelector(project string) briefingSelector {
	kind := strings.TrimSpace(os.Getenv("THREENGRAM_BRIEFING_KIND"))
	switch kind {
	case "all":
		return briefingSelector{Kind: "all"}
	case "scope":
		if scope := strings.TrimSpace(os.Getenv("THREENGRAM_SCOPE")); scope != "" {
			return briefingSelector{Kind: "scope", Scope: scope}
		}
		return briefingSelector{Kind: "all"}
	case "project":
		if project != "" && project != "unknown" {
			return briefingSelector{Kind: "project", Project: project}
		}
		return briefingSelector{Kind: "all"}
	}

	if project != "" && project != "unknown" {
		return briefingSelector{Kind: "project", Project: project}
	}
	return briefingSelector{Kind: "all"}
}

// buildBriefingQuery encodes the selector as the REST GET's flat query keys
// (kind plus the matching scope/project), exactly as router.ts reshapes them
// back into the nested selector before the single schema parse.
//
// `mode=full` is REQUIRED, not a preference. The default `brief` slice is counts
// plus a small top slice per section, and the SessionStart contract is "every
// startup delivers today's full bounded live-state briefing" — a briefing that
// silently dropped open commitments would also stamp `briefed_memories` the
// closer then treats as everything the agent saw. The local
// `BRIEFING_MAX_TOKENS` truncation is what bounds the output, and the surviving
// rows are what gets stamped.
func buildBriefingQuery(s briefingSelector) string {
	values := url.Values{}
	encodeSelector(values, s)
	values.Set("mode", "full")
	return "?" + values.Encode()
}

// encodeSelector writes a selector as the flat query keys router.ts reshapes
// into the nested selector. scope_project carries both keys and an explicit
// includeUnscoped, so a request never relies on the server default to stay
// strict.
func encodeSelector(values url.Values, s briefingSelector) {
	values.Set("kind", s.Kind)
	switch s.Kind {
	case "scope":
		values.Set("scope", s.Scope)
	case "project":
		values.Set("project", s.Project)
	case "scope_project":
		values.Set("scope", s.Scope)
		values.Set("project", s.Project)
		values.Set("includeUnscoped", strconv.FormatBool(s.IncludeUnscoped != nil && *s.IncludeUnscoped))
	}
}

// briefedRow pairs one briefed commitment with the byte offset just past the
// line that rendered it. That offset is the whole point: local truncation
// happens on the RENDERED string, so "which rows did the agent actually see" is
// answerable only by replaying the cut against per-row offsets.
type briefedRow struct {
	memory    briefedMemory
	endOffset int
}

// survivingBriefed returns the rows whose rendered line ended at or before the
// truncation point — the exact set the open POST is allowed to stamp.
func survivingBriefed(rows []briefedRow, cut int) []briefedMemory {
	survivors := make([]briefedMemory, 0, len(rows))
	for _, row := range rows {
		if row.endOffset <= cut {
			survivors = append(survivors, row.memory)
		}
	}
	return survivors
}

// watchedRow is briefedRow's twin for the changes watermark.
type watchedRow struct {
	memory    watchedMemory
	endOffset int
}

func survivingWatched(rows []watchedRow, cut int) []watchedMemory {
	survivors := make([]watchedMemory, 0, len(rows))
	for _, row := range rows {
		if row.endOffset <= cut {
			survivors = append(survivors, row.memory)
		}
	}
	return survivors
}

// watchedCollector gathers the commitments, blockers and decisions in render
// order, as a set and under the same generated cap as the briefed rows.
type watchedCollector struct {
	rows []watchedRow
	seen map[string]struct{}
}

func (c *watchedCollector) add(id, state string, endOffset int) {
	if _, dup := c.seen[id]; dup || id == "" || len(c.rows) >= maxBriefedMemories {
		return
	}
	if c.seen == nil {
		c.seen = map[string]struct{}{}
	}
	c.seen[id] = struct{}{}
	c.rows = append(c.rows, watchedRow{watchedMemory{ID: id, State: state}, endOffset})
}

// briefedCollector accumulates the stampable commitment rows in render order.
//
// It enforces exactly TWO things, and deliberately no more: the list cap
// (generated from MAX_BRIEFED_MEMORIES — past it the whole open 400s), and
// set semantics. It does NOT re-check the id's uuid form or the field lengths:
// those rows come from this server's own typed briefing output, `resolve` and
// `briefedMemorySchema` are the validators, and a Go copy of those constraints
// is the second boundary AGENTS.md hard rule 2 forbids. A row that really is
// malformed 400s the open with a stderr line, which is the honest outcome.
type briefedCollector struct {
	rows []briefedRow
	seen map[string]struct{}
}

// add records one commitment. Only COMMITMENTS are stampable: they are the only
// briefing rows carrying `{id, topic, status}`, and `resolve` takes a memory
// id. The stamp is inlined by `GET /api/v1/prompts/debrief` as the id list the
// model resolves against, and returned by `GET /api/v1/agent-sessions/{sessionRunId}` so a recall
// reader can compare it with what the run's events resolved.
func (c *briefedCollector) add(item briefingCommitment, endOffset int) {
	if len(c.rows) >= maxBriefedMemories {
		return
	}
	if c.seen == nil {
		c.seen = map[string]struct{}{}
	}
	// The overdue split re-lists commitments, so the same memory can render
	// twice; the stamp is a set.
	if _, dup := c.seen[item.MemoryID]; dup {
		return
	}
	c.seen[item.MemoryID] = struct{}{}
	c.rows = append(c.rows, briefedRow{
		memory: briefedMemory{
			ID:     item.MemoryID,
			Topic:  item.Topic,
			Status: item.Status,
		},
		endOffset: endOffset,
	})
}

// renderBriefing returns the markdown briefing AND the per-row offsets the
// truncation replay needs, for the briefed and the watched rows.
func renderBriefing(resp *briefingResponse, project string) (string, []briefedRow, []watchedRow) {
	var out strings.Builder
	var collector briefedCollector
	var watched watchedCollector

	fmt.Fprintf(&out, "## 3ngram Session Briefing: %s\n\n", project)

	out.WriteString("**Overdue**:\n")
	writeCommitments(&out, resp.Overdue, &collector, &watched)
	out.WriteString("\n")
	out.WriteString("**Blockers**:\n")
	writeMemories(&out, resp.Blockers, &watched)
	out.WriteString("\n")
	out.WriteString("**Commitments**:\n")
	writeCommitments(&out, resp.Commitments, &collector, &watched)
	out.WriteString("\n")
	fmt.Fprintf(&out, "**Stale**:\n%s\n", formatMemories(resp.StaleCandidates))
	out.WriteString("**Recent decisions**:\n")
	writeMemories(&out, resp.RecentDecisions, &watched)
	out.WriteString("\n")
	fmt.Fprintf(&out, "**Preferences**:\n%s", formatMemories(resp.Preferences))

	return out.String(), collector.rows, watched.rows
}

// writeCommitments renders one commitment section INTO the shared builder, so
// the offset it hands the collector is absolute in the final briefing. A nil
// collector renders the same bytes and records nothing.
func writeCommitments(out *strings.Builder, section commitmentSection, collector *briefedCollector, watched *watchedCollector) {
	if section.Count == 0 || len(section.Items) == 0 {
		out.WriteString("None")
		return
	}
	for _, item := range section.Items {
		line := fmt.Sprintf("- **%s** (%s)", item.Topic, item.Status)
		if item.DueAt != "" {
			line += fmt.Sprintf(" due %s", item.DueAt)
		}
		if item.Overdue {
			line += " [overdue]"
		}
		out.WriteString(line)
		out.WriteString("\n")
		if collector != nil {
			collector.add(item, out.Len())
		}
		if watched != nil {
			watched.add(item.MemoryID, item.Status, out.Len())
		}
	}
	if section.Count > len(section.Items) {
		fmt.Fprintf(out, "...and %d more\n", section.Count-len(section.Items))
	}
}

func formatCommitments(section commitmentSection) string {
	var out strings.Builder
	writeCommitments(&out, section, nil, nil)
	return out.String()
}

func formatMemories(section memorySection) string {
	var out strings.Builder
	writeMemories(&out, section, nil)
	return out.String()
}

// writeMemories renders one memory section into the shared builder, for the
// same reason writeCommitments does. A nil collector records nothing.
func writeMemories(out *strings.Builder, section memorySection, watched *watchedCollector) {
	if section.Count == 0 || len(section.Items) == 0 {
		out.WriteString("None")
		return
	}
	for _, item := range section.Items {
		line := fmt.Sprintf("- **%s**", item.Topic)
		if item.MemoryType != "" {
			line += fmt.Sprintf(" (%s)", item.MemoryType)
		}
		out.WriteString(line)
		out.WriteString("\n")
		if watched != nil {
			// The briefing lists only live memories in these sections.
			watched.add(item.ID, "active", out.Len())
		}
	}
	if section.Count > len(section.Items) {
		fmt.Fprintf(out, "...and %d more\n", section.Count-len(section.Items))
	}
}

func envInt(key string, defaultVal int) int {
	if s := os.Getenv(key); s != "" {
		if v, err := strconv.Atoi(s); err == nil {
			return v
		}
	}
	return defaultVal
}
