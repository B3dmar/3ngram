// SPDX-License-Identifier: Apache-2.0
package main

import (
	"bytes"
	"encoding/json"
	"strings"
)

// historyShape is the presence view of a history answer. Each group the route
// always sends is a pointer, so an omitted or null group is told apart from an
// empty one. sections is optional by contract: older servers omit it, and that
// means every section loaded. Omitted is not null, though, so it is kept raw.
type historyShape struct {
	Memory  *json.RawMessage `json:"memory"`
	Lineage *struct {
		Nodes     *[]json.RawMessage `json:"nodes"`
		Edges     *[]json.RawMessage `json:"edges"`
		Truncated *bool              `json:"truncated"`
	} `json:"lineage"`
	DirectRelationships *struct {
		Predecessors *[]json.RawMessage `json:"predecessors"`
		Successors   *[]json.RawMessage `json:"successors"`
		Truncated    *bool              `json:"truncated"`
	} `json:"directRelationships"`
	AuditEvents     *[]json.RawMessage `json:"auditEvents"`
	EventsTruncated *bool              `json:"eventsTruncated"`
	Sections        json.RawMessage    `json:"sections"`
}

type historySectionsShape struct {
	Lineage *string `json:"lineage"`
	Events  *string `json:"events"`
}

// The identity fields every memory in a history answer carries, null or not.
var (
	historyIdentityFields   = []string{"id", "memoryType", "topic", "scope", "status", "recordedAt", "isCurrent", "lifecycleState"}
	historyIdentityNullable = []string{"project", "validTo"}
)

// The fields the detail shows from GET /api/v1/memories/:id. commitmentStatus
// is left out: the route omits it when it is not set.
var (
	memoryDetailFields   = []string{"id", "memoryType", "topic", "content", "scope", "status", "validFrom", "recordedAt"}
	memoryDetailNullable = []string{"project", "validTo", "tags"}
)

// decodeHistory accepts a history answer only when it is about memoryID and
// complete. A group that is missing would otherwise decode as an empty one,
// and an empty lineage reads as a searched window with nothing in it.
func decodeHistory(raw json.RawMessage, memoryID string) (historyResponse, *readError) {
	bad := &readError{Kind: kindBadResponse, Route: "history"}
	var shape historyShape
	var h historyResponse
	if json.Unmarshal(raw, &shape) != nil || json.Unmarshal(raw, &h) != nil {
		return historyResponse{}, bad
	}
	if !historyShapeComplete(shape) || !historySectionsValid(shape) || !historyRawFieldsValid(shape) {
		return historyResponse{}, bad
	}
	if !strings.EqualFold(h.Memory.ID, memoryID) || !historyValuesValid(h, memoryID) {
		return historyResponse{}, bad
	}
	return h, nil
}

func historyShapeComplete(shape historyShape) bool {
	l, d := shape.Lineage, shape.DirectRelationships
	return shape.Memory != nil && l != nil && l.Nodes != nil && l.Edges != nil && l.Truncated != nil &&
		d != nil && d.Predecessors != nil && d.Successors != nil && d.Truncated != nil &&
		shape.AuditEvents != nil && shape.EventsTruncated != nil
}

func historySectionsValid(shape historyShape) bool {
	if shape.Sections == nil {
		return true
	}
	var sec *historySectionsShape
	if json.Unmarshal(shape.Sections, &sec) != nil || sec == nil ||
		!knownSectionStatus(sec.Lineage) || !knownSectionStatus(sec.Events) {
		return false
	}
	// An unavailable section comes back empty; one that carries rows
	// anyway says two things at once, and neither can be trusted.
	l, d := shape.Lineage, shape.DirectRelationships
	lineageRows := len(*l.Nodes) + len(*l.Edges) + len(*d.Predecessors) + len(*d.Successors)
	return (*sec.Lineage != "unavailable" || lineageRows == 0) &&
		(*sec.Events != "unavailable" || len(*shape.AuditEvents) == 0)
}

// historyRawFieldsValid checks that every memory the history names carries the
// identity fields the output shows; a missing one would be emitted as a zero
// value (a successor reported as not current, a blank recordedAt).
func historyRawFieldsValid(shape historyShape) bool {
	if !hasFields(*shape.Memory, historyIdentityFields, historyIdentityNullable) {
		return false
	}
	for _, node := range *shape.Lineage.Nodes {
		if !hasFields(node, historyIdentityFields, historyIdentityNullable) {
			return false
		}
	}
	d := shape.DirectRelationships
	for _, raw := range append(append([]json.RawMessage{}, *d.Predecessors...), *d.Successors...) {
		var rel struct {
			Memory json.RawMessage `json:"memory"`
		}
		if json.Unmarshal(raw, &rel) != nil || !hasFields(rel.Memory, historyIdentityFields, historyIdentityNullable) {
			return false
		}
	}
	return true
}

func historyValuesValid(h historyResponse, memoryID string) bool {
	// Every memory the history names must state its filing. Without it the
	// memory can neither be shown nor honestly counted as outside the selector.
	for _, node := range h.Lineage.Nodes {
		if node.ID == "" || !statesFiling(node.Scope, node.Project) {
			return false
		}
	}
	for _, edge := range h.Lineage.Edges {
		if !edgeComplete(edge) {
			return false
		}
	}
	// The audit events are what the source block and the event list read.
	for _, ev := range h.AuditEvents {
		if ev.EventKind == "" || ev.ActorKind == "" || ev.CreatedAt == "" {
			return false
		}
	}
	return historyRelationshipsValid(h, memoryID)
}

// historyRelationshipsValid verifies that each direct relationship's edge is
// whole and joins the inspected memory to that relationship's memory, in the
// direction its group says: a predecessor's edge starts at the inspected
// memory, a successor's ends there. An edge that does not would be skipped as
// evidence in silence.
func historyRelationshipsValid(h historyResponse, memoryID string) bool {
	for _, rel := range h.DirectRelationships.Predecessors {
		if !relationshipComplete(rel) || !strings.EqualFold(rel.Edge.FromID, memoryID) || !strings.EqualFold(rel.Edge.ToID, rel.Memory.ID) {
			return false
		}
	}
	for _, rel := range h.DirectRelationships.Successors {
		if !relationshipComplete(rel) || !strings.EqualFold(rel.Edge.ToID, memoryID) || !strings.EqualFold(rel.Edge.FromID, rel.Memory.ID) {
			return false
		}
	}
	return true
}

// hasFields reports whether raw is a JSON object with every key in required
// set to a non-null value, and every key in nullable present, null or not.
func hasFields(raw json.RawMessage, required, nullable []string) bool {
	var fields map[string]json.RawMessage
	if json.Unmarshal(raw, &fields) != nil || fields == nil {
		return false
	}
	for _, key := range required {
		if v, ok := fields[key]; !ok || bytes.Equal(bytes.TrimSpace(v), []byte("null")) {
			return false
		}
	}
	for _, key := range nullable {
		if _, ok := fields[key]; !ok {
			return false
		}
	}
	return true
}

func edgeComplete(e historyEdge) bool {
	return e.ID != "" && e.FromID != "" && e.ToID != "" && e.EdgeType != ""
}

func relationshipComplete(rel historyRelationship) bool {
	return rel.Memory.ID != "" && statesFiling(rel.Memory.Scope, rel.Memory.Project) && edgeComplete(rel.Edge)
}

func knownSectionStatus(status *string) bool {
	return status != nil && (*status == "ok" || *status == "unavailable")
}

// statesFiling reports whether an answer said where a memory is filed: a
// scope (never empty in a real row) and a project field, null or not.
func statesFiling(scope string, project jsonNullable) bool {
	return scope != "" && project.Present
}
