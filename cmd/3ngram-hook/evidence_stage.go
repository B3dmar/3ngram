// SPDX-License-Identifier: Apache-2.0
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
)

// The ONE write `3ngram-hook commitments check` makes: staging an evidence
// resolution proposal for a commitment whose doneWhen reached its done state
// (issue #662, criterion 5). Nothing resolves here; the owner accepts or
// rejects the proposal in review_proposals.
//
// This file sits outside the commitments*.go and readapi*.go globs on purpose,
// so the read-only test over the commitments data path is unchanged, and
// TestEvidenceStageIsTheOnlyWrite pins it to exactly this one POST route.

const evidenceStageRoute = "/api/v1/resolution-proposals/evidence"

// maxStageResponse bounds the response read; the body is a small envelope.
const maxStageResponse = 64 << 10

// Stage outcomes the route answers 200 with, and what a refusal is called.
const (
	stageStaged  = "staged"
	stagePending = "pending"
	stageDecided = "decided"
	stageRefused = "refused"
)

type stageBody struct {
	MemoryID      string `json:"memoryId"`
	Reference     string `json:"reference"`
	ObservedState string `json:"observedState"`
	ObservedAt    string `json:"observedAt"`
}

// stageEvidence posts one observation. It returns the route's outcome, or
// `refused` for a 409 (the server checked the commitment and declined), or a
// classified failure. It never returns or logs the response body: a refusal's
// detail is fixed text, but the outcome word is all a caller needs.
func stageEvidence(ctx context.Context, cfg readConfig, body stageBody) (string, *readError) {
	payload, err := json.Marshal(body)
	if err != nil {
		return "", &readError{Kind: kindBadRequest, Route: "stage"}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, cfg.base+evidenceStageRoute, bytes.NewReader(payload))
	if err != nil {
		return "", &readError{Kind: kindBadRequest, Route: "stage"}
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	if cfg.key != "" {
		req.Header.Set("X-API-Key", cfg.key)
	}
	resp, err := stageClient.Do(req)
	if err != nil {
		return "", classifyReadFailure(ctx, "stage", 0, err)
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxStageResponse+1))
	if err != nil {
		return "", classifyReadFailure(ctx, "stage", resp.StatusCode, err)
	}
	switch {
	case resp.StatusCode == http.StatusConflict:
		return stageRefused, nil
	case resp.StatusCode != http.StatusOK:
		return "", classifyReadFailure(ctx, "stage", resp.StatusCode, nil)
	case len(data) > maxStageResponse:
		return "", &readError{Kind: kindBadResponse, Route: "stage", Status: resp.StatusCode}
	}
	var out struct {
		Outcome string `json:"outcome"`
	}
	if json.Unmarshal(data, &out) != nil {
		return "", &readError{Kind: kindBadResponse, Route: "stage", Status: resp.StatusCode}
	}
	switch out.Outcome {
	case stageStaged, stagePending, stageDecided:
		return out.Outcome, nil
	}
	return "", &readError{Kind: kindBadResponse, Route: "stage", Status: resp.StatusCode}
}

// stageClient never follows a redirect: a 3xx would replay the write, and the
// key, somewhere the API base did not name. The deadline lives on the
// request's context, as for readClient.
var stageClient = &http.Client{
	CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	},
}
