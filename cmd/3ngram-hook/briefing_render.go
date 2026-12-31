// SPDX-License-Identifier: Apache-2.0
package main

import (
	"fmt"
	"strings"
)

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
	out.WriteString("**Stale**:\n")
	writeMemories(&out, resp.StaleCandidates, &watched)
	out.WriteString("\n")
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
		// Stale lists every type; only these two are watched. The briefing
		// lists only live memories in these sections.
		if watched != nil && (item.MemoryType == "decision" || item.MemoryType == "blocker") {
			watched.add(item.ID, "active", out.Len())
		}
	}
	if section.Count > len(section.Items) {
		fmt.Fprintf(out, "...and %d more\n", section.Count-len(section.Items))
	}
}
