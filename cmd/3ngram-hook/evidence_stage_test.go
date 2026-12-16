// SPDX-License-Identifier: Apache-2.0
package main

import (
	"context"
	"encoding/json"
	"go/ast"
	"go/parser"
	"go/token"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// The evidence check's one write is pinned structurally: evidence_stage.go
// builds exactly one request, http.MethodPost to cfg.base+evidenceStageRoute,
// and that constant is the staging route; the rest of the check builds no
// request at all and reaches the API only through apiGet and stageEvidence.
// The read-only test over commitments*.go and readapi*.go is unchanged.
func TestEvidenceStageIsTheOnlyWrite(t *testing.T) {
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, "evidence_stage.go", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	if got := stringConst(t, file, "evidenceStageRoute"); got != "/api/v1/resolution-proposals/evidence" {
		t.Fatalf("evidenceStageRoute = %q", got)
	}
	var requests int
	ast.Inspect(file, func(n ast.Node) bool {
		switch node := n.(type) {
		case *ast.CallExpr:
			if name := selectorName(node.Fun); strings.HasPrefix(name, "http.NewRequest") {
				requests++
				if name != "http.NewRequestWithContext" || len(node.Args) < 3 {
					t.Errorf("request built with %s", name)
					return true
				}
				if m := selectorName(node.Args[1]); m != "http.MethodPost" {
					t.Errorf("request method is %q, not http.MethodPost", m)
				}
				bin, ok := node.Args[2].(*ast.BinaryExpr)
				if !ok || selectorName(bin.X) != "cfg.base" || identName(bin.Y) != "evidenceStageRoute" {
					t.Errorf("request URL is not cfg.base + evidenceStageRoute")
				}
			}
			switch selectorName(node.Fun) {
			case "http.Get", "http.Post", "http.PostForm", "http.Head":
				t.Errorf("convenience call %s", selectorName(node.Fun))
			}
		case *ast.SelectorExpr:
			name := selectorName(node)
			if strings.HasPrefix(name, "http.Method") && name != "http.MethodPost" {
				t.Errorf("references %s", name)
			}
			if name == "http.DefaultClient" {
				t.Errorf("references http.DefaultClient")
			}
		case *ast.Ident:
			if node.Name == "apiRequest" {
				t.Errorf("references apiRequest")
			}
		}
		return true
	})
	if requests != 1 {
		t.Fatalf("evidence_stage.go builds %d requests, want exactly 1", requests)
	}

	others, _ := filepath.Glob("evidence_*.go")
	for _, name := range others {
		if name == "evidence_stage.go" || strings.HasSuffix(name, "_test.go") {
			continue
		}
		f, err := parser.ParseFile(token.NewFileSet(), name, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		ast.Inspect(f, func(n ast.Node) bool {
			switch node := n.(type) {
			case *ast.SelectorExpr:
				s := selectorName(node)
				if strings.HasPrefix(s, "http.") || strings.HasSuffix(s, ".Do") || s == "cfg.request" {
					t.Errorf("%s references %s; only evidence_stage.go may build a request", name, s)
				}
			case *ast.Ident:
				if node.Name == "apiRequest" {
					t.Errorf("%s references apiRequest", name)
				}
			}
			return true
		})
	}
}

func stringConst(t *testing.T, file *ast.File, name string) string {
	t.Helper()
	for _, decl := range file.Decls {
		gen, ok := decl.(*ast.GenDecl)
		if !ok || gen.Tok != token.CONST {
			continue
		}
		for _, spec := range gen.Specs {
			vs := spec.(*ast.ValueSpec)
			for i, id := range vs.Names {
				if id.Name == name && i < len(vs.Values) {
					if lit, ok := vs.Values[i].(*ast.BasicLit); ok {
						s, _ := strconv.Unquote(lit.Value)
						return s
					}
				}
			}
		}
	}
	t.Fatalf("no string constant %s", name)
	return ""
}

func selectorName(e ast.Expr) string {
	sel, ok := e.(*ast.SelectorExpr)
	if !ok {
		return ""
	}
	if x := identName(sel.X); x != "" {
		return x + "." + sel.Sel.Name
	}
	return ""
}

func identName(e ast.Expr) string {
	if id, ok := e.(*ast.Ident); ok {
		return id.Name
	}
	return ""
}

func TestStageEvidence(t *testing.T) {
	body := stageBody{
		MemoryID:      "01a28082-428b-7a6e-ac2e-28aa00c849d4",
		Reference:     "https://github.com/B3dmar/3ngram/pull/660",
		ObservedState: doneStateMerged,
		ObservedAt:    "2026-12-16T21:00:00.000Z",
	}
	cases := []struct {
		name    string
		status  int
		reply   string
		want    string
		failure string
	}{
		{"staged", 200, `{"outcome":"staged","proposal":{}}`, stageStaged, ""},
		{"pending", 200, `{"outcome":"pending","proposal":{}}`, stagePending, ""},
		{"decided", 200, `{"outcome":"decided","proposal":{}}`, stageDecided, ""},
		{"refused", 409, `{"error":"evidence_refused","detail":"x"}`, stageRefused, ""},
		{"an unknown outcome", 200, `{"outcome":"resolved"}`, "", kindBadResponse},
		{"not found", 404, `{"error":"not_found"}`, "", kindNotFound},
		{"unauthorized", 401, `{"error":"unauthorized"}`, "", kindAuth},
		{"a redirect is not followed", 307, ``, "", kindBadRequest},
		{"server error", 503, ``, "", kindUnavailable},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			var gotMethod, gotPath, gotKey string
			var gotBody stageBody
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				gotMethod, gotPath, gotKey = r.Method, r.URL.Path, r.Header.Get("X-API-Key")
				data, _ := io.ReadAll(r.Body)
				_ = json.Unmarshal(data, &gotBody)
				if c.status == 307 {
					w.Header().Set("Location", "http://127.0.0.1:1/elsewhere")
				}
				w.WriteHeader(c.status)
				_, _ = w.Write([]byte(c.reply))
			}))
			defer srv.Close()
			outcome, failure := stageEvidence(context.Background(), readConfig{base: srv.URL, key: testAPIKey}, body)
			if gotMethod != http.MethodPost || gotPath != evidenceStageRoute || gotKey != testAPIKey || gotBody != body {
				t.Fatalf("sent %s %s key=%v body=%+v", gotMethod, gotPath, gotKey == testAPIKey, gotBody)
			}
			if outcome != c.want {
				t.Errorf("outcome = %q, want %q", outcome, c.want)
			}
			if (failure == nil) != (c.failure == "") || (failure != nil && failure.Kind != c.failure) {
				t.Errorf("failure = %+v, want %q", failure, c.failure)
			}
		})
	}
}
