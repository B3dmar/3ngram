// SPDX-License-Identifier: Apache-2.0
package main

// memoryInSelector decides membership exactly as the briefing filter does:
// kind=project matches the project in any scope; scope_project matches the
// scope and project, plus a null project only when unscoped records were asked
// for.
//
// project must have been in the answer: an omitted project is not a null one,
// and a memory whose filing the answer does not state is outside.
func memoryInSelector(scope string, project jsonNullable, sel briefingSelector) (bool, string) {
	if !project.Present {
		return false, ""
	}
	switch sel.Kind {
	case "project":
		if project.Value != nil && *project.Value == sel.Project {
			return true, filingProject
		}
	case "scope_project":
		if scope != sel.Scope {
			return false, ""
		}
		if project.Value != nil && *project.Value == sel.Project {
			return true, filingProject
		}
		if project.Value == nil && sel.IncludeUnscoped != nil && *sel.IncludeUnscoped {
			return true, filingUnscoped
		}
	}
	return false, ""
}

// redactHistory keeps what the history says about the commitment itself and
// about memories inside the selector, and reduces everything else to counts.
// It returns the set of memory ids the caller may show, which edges and
// proposals are then checked against.
func redactHistory(memoryID string, h historyResponse, sel briefingSelector) (*commitmentHistory, map[string]bool) {
	out := &commitmentHistory{
		lineageOK:              h.Sections.Lineage != "unavailable",
		Events:                 h.AuditEvents,
		EventsTruncated:        h.EventsTruncated,
		Lineage:                []historyMemory{},
		Edges:                  []historyEdge{},
		Relationships:          []historyRelationship{},
		LineageTruncated:       h.Lineage.Truncated,
		RelationshipsTruncated: h.DirectRelationships.Truncated,
	}
	if out.Events == nil {
		out.Events = []auditEvent{}
	}
	visible := map[string]bool{memoryID: true}
	redactLineageNodes(memoryID, h.Lineage.Nodes, sel, out, visible)
	redactRelationships(h.DirectRelationships.Successors, sel, out, visible)
	redactRelationships(h.DirectRelationships.Predecessors, sel, out, visible)
	redactLineageEdges(h.Lineage.Edges, out, visible)
	return out, visible
}

func redactLineageNodes(memoryID string, nodes []historyMemory, sel briefingSelector, out *commitmentHistory, visible map[string]bool) {
	for _, node := range nodes {
		if node.ID == memoryID {
			continue
		}
		if ok, _ := memoryInSelector(node.Scope, node.Project, sel); ok {
			visible[node.ID] = true
			out.Lineage = append(out.Lineage, node)
		} else {
			out.Hidden.Nodes++
		}
	}
}

func redactRelationships(rels []historyRelationship, sel briefingSelector, out *commitmentHistory, visible map[string]bool) {
	for _, rel := range rels {
		if ok, _ := memoryInSelector(rel.Memory.Scope, rel.Memory.Project, sel); ok {
			visible[rel.Memory.ID] = true
			out.Relationships = append(out.Relationships, rel)
		} else {
			out.Hidden.Relationships++
		}
	}
}

// redactLineageEdges shows an edge only when BOTH its ends are visible: its
// ids alone would otherwise confirm that a hidden memory exists and how it
// relates.
func redactLineageEdges(edges []historyEdge, out *commitmentHistory, visible map[string]bool) {
	for _, edge := range edges {
		if visible[edge.FromID] && visible[edge.ToID] {
			out.Edges = append(out.Edges, edge)
		} else {
			out.Hidden.Edges++
		}
	}
}

// creationOf reads who and when from the commitment's create (or import)
// event, when the bounded event list reached back that far.
func creationOf(events []auditEvent) (*string, *string) {
	for _, ev := range events {
		if ev.EventKind == "create" || ev.EventKind == "import" {
			actor, at := ev.ActorKind, ev.CreatedAt
			return &actor, &at
		}
	}
	return nil, nil
}

func historySectionParts(h historyResponse) []partialPart {
	var parts []partialPart
	if h.Sections.Lineage == "unavailable" {
		parts = append(parts, partialPart{Part: "lineage", Reason: kindUnavailable})
	}
	if h.Sections.Events == "unavailable" {
		parts = append(parts, partialPart{Part: "events", Reason: kindUnavailable})
	}
	if h.Lineage.Truncated {
		parts = append(parts, partialPart{Part: "lineage", Reason: "truncated"})
	}
	if h.DirectRelationships.Truncated {
		parts = append(parts, partialPart{Part: "relationships", Reason: "truncated"})
	}
	if h.EventsTruncated {
		parts = append(parts, partialPart{Part: "events", Reason: "truncated"})
	}
	return parts
}
