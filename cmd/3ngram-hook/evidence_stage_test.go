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
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// The evidence check's one write is pinned structurally, by an allowlist:
// evidence_stage.go imports only what staging needs, names only allowed parts
// of net/http, builds exactly one request (http.MethodPost to
// cfg.base+evidenceStageRoute, a constant that is the staging route) and
// sends it once, through stageClient. The other evidence files import no
// network package and send nothing. The read-only test over commitments*.go
// and readapi*.go is unchanged.
func TestEvidenceStageIsTheOnlyWrite(t *testing.T) {
	file, err := parser.ParseFile(token.NewFileSet(), "evidence_stage.go", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	if got := stringConst(t, file, "evidenceStageRoute"); got != "/api/v1/resolution-proposals/evidence" {
		t.Fatalf("evidenceStageRoute = %q", got)
	}
	files, _ := filepath.Glob("evidence_*.go")
	var scanned []string
	for _, name := range files {
		if strings.HasSuffix(name, "_test.go") {
			continue
		}
		scanned = append(scanned, name)
		src, err := os.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		if v := writePinViolations(t, name, src, name == "evidence_stage.go"); len(v) > 0 {
			t.Errorf("%s: %s", name, strings.Join(v, "; "))
		}
	}
	if strings.Join(scanned, " ") != "evidence_check.go evidence_done.go evidence_stage.go" {
		t.Errorf("scanned %v", scanned)
	}
}

// The checker itself catches representative ways around the pin.
func TestWritePinCatchesForbiddenOperations(t *testing.T) {
	const ok = `package main
import ("bytes";"context";"net/http")
const evidenceStageRoute = "/api/v1/resolution-proposals/evidence"
var stageClient = &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
func stage(ctx context.Context, cfg readConfig) int {
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, cfg.base+evidenceStageRoute, bytes.NewReader(nil))
	resp, _ := stageClient.Do(req)
	return resp.StatusCode - http.StatusOK
}
`
	if v := writePinViolations(t, "ok.go", []byte(ok), true); len(v) > 0 {
		t.Fatalf("the allowed shape is refused: %v", v)
	}
	stage := map[string]string{
		"convenience post":   `resp, _ := http.Post(cfg.base, "", nil)`,
		"default client":     `resp, _ := http.DefaultClient.Do(req)`,
		"other method":       `req, _ := http.NewRequestWithContext(ctx, http.MethodDelete, cfg.base+evidenceStageRoute, nil)`,
		"plain NewRequest":   `req, _ := http.NewRequest(http.MethodPost, cfg.base+evidenceStageRoute, nil)`,
		"other route":        `req, _ := http.NewRequestWithContext(ctx, http.MethodPost, cfg.base+"/api/v1/memories", nil)`,
		"second request":     `req, _ := http.NewRequestWithContext(ctx, http.MethodPost, cfg.base+evidenceStageRoute, nil); req2, _ := http.NewRequestWithContext(ctx, http.MethodPost, cfg.base+evidenceStageRoute, nil); _ = req2`,
		"second send":        `resp, _ := stageClient.Do(req); resp, _ = stageClient.Do(req)`,
		"another client":     `resp, _ := (&http.Client{}).Do(req)`,
		"a transport":        `resp, _ := http.DefaultTransport.RoundTrip(req)`,
		"the shared writer":  `resp := apiRequest(ctx, cfg, req)`,
		"the read path":      `resp := cfg.request(ctx, req)`,
		"method by variable": `m := "DELETE"; req, _ := http.NewRequestWithContext(ctx, m, cfg.base+evidenceStageRoute, nil)`,
	}
	for name, body := range stage {
		src := "package main\nimport \"net/http\"\nfunc f(ctx context.Context, cfg readConfig, req *http.Request) {\n" + body + "\n}\n"
		if v := writePinViolations(t, name, []byte(src), true); len(v) == 0 {
			t.Errorf("stage file, %s: not caught", name)
		}
	}
	other := map[string]string{
		"imports net/http":  `import "net/http"` + "\nvar _ = http.MethodGet",
		"imports net":       `import "net"` + "\nvar _ = net.Dial",
		"sends with Do":     `func f() { stageClient.Do(nil) }`,
		"the shared writer": `func f() { apiRequest(nil) }`,
		"the read path":     `func f(cfg readConfig) { cfg.request(nil) }`,
		"posts":             `func f(c client) { c.Post("x") }`,
	}
	for name, body := range other {
		if v := writePinViolations(t, name, []byte("package main\n"+body+"\n"), false); len(v) == 0 {
			t.Errorf("other file, %s: not caught", name)
		}
	}
}

// Allowed in evidence_stage.go.
var (
	stageImports  = map[string]bool{"bytes": true, "context": true, "encoding/json": true, "io": true, "net/http": true}
	stageHTTPUses = map[string]bool{"http.NewRequestWithContext": true, "http.MethodPost": true, "http.Client": true, "http.Request": true, "http.ErrUseLastResponse": true}
	// Imports no other evidence file may have.
	networkImports = map[string]bool{"net": true, "net/http": true, "net/http/httputil": true, "net/rpc": true, "net/smtp": true, "crypto/tls": true}
	// Calls that send something, by method name.
	sendMethods = map[string]bool{"Do": true, "Post": true, "PostForm": true, "Put": true, "Patch": true, "Delete": true, "RoundTrip": true, "Dial": true, "DialContext": true}
)

func writePinViolations(t *testing.T, name string, src []byte, stage bool) []string {
	t.Helper()
	file, err := parser.ParseFile(token.NewFileSet(), name, src, 0)
	if err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	var v []string
	for _, imp := range file.Imports {
		path, _ := strconv.Unquote(imp.Path.Value)
		if (stage && !stageImports[path]) || (!stage && networkImports[path]) {
			v = append(v, "imports "+path)
		}
	}
	requests, sends := 0, 0
	ast.Inspect(file, func(n ast.Node) bool {
		switch node := n.(type) {
		case *ast.Ident:
			if node.Name == "apiRequest" {
				v = append(v, "references apiRequest")
			}
		case *ast.SelectorExpr:
			name := selectorName(node)
			if name == "cfg.request" {
				v = append(v, "references cfg.request")
			}
			if stage && strings.HasPrefix(name, "http.") && !stageHTTPUses[name] && !strings.HasPrefix(name, "http.Status") {
				v = append(v, "references "+name)
			}
		case *ast.CallExpr:
			sel, isSel := node.Fun.(*ast.SelectorExpr)
			if selectorName(node.Fun) == "http.NewRequestWithContext" {
				requests++
				if len(node.Args) < 3 || selectorName(node.Args[1]) != "http.MethodPost" {
					v = append(v, "a request whose method is not http.MethodPost")
				}
				bin, ok := node.Args[2].(*ast.BinaryExpr)
				if !ok || selectorName(bin.X) != "cfg.base" || identName(bin.Y) != "evidenceStageRoute" {
					v = append(v, "a request whose URL is not cfg.base + evidenceStageRoute")
				}
			}
			if isSel && sendMethods[sel.Sel.Name] && selectorName(node.Fun) != "http.NewRequestWithContext" {
				if stage && selectorName(node.Fun) == "stageClient.Do" {
					sends++
				} else if !strings.HasPrefix(selectorName(node.Fun), "http.") || !stage {
					v = append(v, "sends with "+sel.Sel.Name)
				}
			}
		}
		return true
	})
	if stage && (requests > 1 || sends > 1 || (requests == 1) != (sends == 1)) {
		v = append(v, "builds "+strconv.Itoa(requests)+" requests and sends "+strconv.Itoa(sends))
	}
	return v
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
