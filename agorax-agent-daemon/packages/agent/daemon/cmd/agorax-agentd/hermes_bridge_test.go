package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	storesqlite "agorax.local/agent-daemon/packages/agent/store-sqlite"
)

func openHermesBridgeTestStore(t *testing.T) *storesqlite.Store {
	t.Helper()
	dbPath := filepath.Join(t.TempDir(), "agent.db")
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("sql.Open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	store := storesqlite.New(db, storesqlite.Options{})
	if err := store.Migrate(context.Background()); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	return store
}

func postHermesBridge(
	t *testing.T,
	store *storesqlite.Store,
	workspaceID string,
	sessionID string,
	payload hermesBridgeActivityRequest,
) *httptest.ResponseRecorder {
	t.Helper()
	body, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("json.Marshal: %v", err)
	}
	req := httptest.NewRequest(
		http.MethodPost,
		"/v1/workspaces/"+workspaceID+"/hermes-bridge/sessions/"+sessionID+"/activity",
		bytes.NewReader(body),
	)
	req.SetPathValue("workspaceID", workspaceID)
	req.SetPathValue("agentSessionID", sessionID)
	rr := httptest.NewRecorder()
	handleHermesBridgeActivity(store)(rr, req)
	return rr
}

func TestHermesBridgeActivityWritesStrongIds(t *testing.T) {
	t.Parallel()
	store := openHermesBridgeTestStore(t)

	rr := postHermesBridge(t, store, "hermes:default", "gw-sess-1", hermesBridgeActivityRequest{
		ProviderSessionID: "gw-sess-1",
		TurnID:            "turn-submit-1",
		Phase:             storesqlite.TurnPhaseSettled,
		Outcome:           storesqlite.TurnOutcomeCompleted,
		Messages: []hermesBridgeMessage{
			{
				MessageID: "user:submit-1",
				TurnID:    "turn-submit-1",
				Role:      "user",
				Kind:      "text",
				Status:    "completed",
				Payload:   map[string]any{"text": "继续", "clientSubmitId": "submit-1"},
			},
			{
				MessageID: "assistant:run-1",
				TurnID:    "turn-submit-1",
				Role:      "assistant",
				Kind:      "text",
				Status:    "completed",
				Payload:   map[string]any{"text": "收到", "runId": "run-1"},
			},
		},
	})
	if rr.Code != http.StatusOK {
		t.Fatalf("status = %d body = %s", rr.Code, rr.Body.String())
	}

	page, ok, err := store.ListSessionMessages(context.Background(), storesqlite.ListSessionMessagesInput{
		WorkspaceID:    "hermes:default",
		AgentSessionID: "gw-sess-1",
		Limit:          20,
	})
	if err != nil || !ok {
		t.Fatalf("ListSessionMessages ok=%v err=%v", ok, err)
	}
	if len(page.Messages) != 2 {
		t.Fatalf("messages = %#v, want 2 strong-id rows", page.Messages)
	}
	if page.Messages[0].MessageID != "user:submit-1" || page.Messages[1].MessageID != "assistant:run-1" {
		t.Fatalf("message ids = %q %q", page.Messages[0].MessageID, page.Messages[1].MessageID)
	}
}

func TestHermesBridgeBatchImportMultipleTurnsInOnePost(t *testing.T) {
	t.Parallel()
	store := openHermesBridgeTestStore(t)

	rr := postHermesBridge(t, store, "hermes:architect", "gw-batch-1", hermesBridgeActivityRequest{
		ProviderSessionID: "gw-batch-1",
		BatchImport:       true,
		Messages: []hermesBridgeMessage{
			{
				MessageID:        "user:t1",
				TurnID:           "turn-t1",
				Role:             "user",
				Kind:             "text",
				Status:           "completed",
				Payload:          map[string]any{"text": "first"},
				OccurredAtUnixMS: 1000,
			},
			{
				MessageID:        "assistant:r1",
				TurnID:           "turn-t1",
				Role:             "assistant",
				Kind:             "text",
				Status:           "completed",
				Payload:          map[string]any{"text": "reply-1"},
				OccurredAtUnixMS: 1001,
			},
			{
				MessageID:        "user:t2",
				TurnID:           "turn-t2",
				Role:             "user",
				Kind:             "text",
				Status:           "completed",
				Payload:          map[string]any{"text": "second"},
				OccurredAtUnixMS: 2000,
			},
			{
				MessageID:        "assistant:r2",
				TurnID:           "turn-t2",
				Role:             "assistant",
				Kind:             "text",
				Status:           "completed",
				Payload:          map[string]any{"text": "reply-2"},
				OccurredAtUnixMS: 2001,
			},
		},
	})
	if rr.Code != http.StatusOK {
		t.Fatalf("status = %d body = %s", rr.Code, rr.Body.String())
	}

	// Idempotent replay must succeed without duplicating messages or erroring.
	rrReplay := postHermesBridge(t, store, "hermes:architect", "gw-batch-1", hermesBridgeActivityRequest{
		ProviderSessionID: "gw-batch-1",
		BatchImport:       true,
		Messages: []hermesBridgeMessage{
			{
				MessageID:        "user:t1",
				TurnID:           "turn-t1",
				Role:             "user",
				Kind:             "text",
				Status:           "completed",
				Payload:          map[string]any{"text": "first"},
				OccurredAtUnixMS: 1000,
			},
		},
	})
	if rrReplay.Code != http.StatusOK {
		t.Fatalf("replay status = %d body = %s", rrReplay.Code, rrReplay.Body.String())
	}

	turns, err := store.ListSessionTurns(context.Background(), "hermes:architect", "gw-batch-1")
	if err != nil {
		t.Fatalf("ListSessionTurns: %v", err)
	}
	if len(turns) != 2 {
		t.Fatalf("turns = %d, want 2", len(turns))
	}
	for _, turn := range turns {
		if turn.Phase != storesqlite.TurnPhaseSettled {
			t.Fatalf("turn %s phase = %q, want settled", turn.TurnID, turn.Phase)
		}
	}

	page, ok, err := store.ListSessionMessages(context.Background(), storesqlite.ListSessionMessagesInput{
		WorkspaceID:    "hermes:architect",
		AgentSessionID: "gw-batch-1",
		Limit:          20,
	})
	if err != nil || !ok || len(page.Messages) != 4 {
		t.Fatalf("ListSessionMessages ok=%v err=%v len=%d", ok, err, len(page.Messages))
	}
}

func TestHermesBridgeSelfHealsStaleLiveTurnWithout400(t *testing.T) {
	t.Parallel()
	store := openHermesBridgeTestStore(t)
	ctx := context.Background()

	// Seed a legacy/stale running turn directly into SQLite as older bridge
	// writes could leave behind on crash/abort.
	if _, err := store.ReportSessionState(ctx, storesqlite.SessionStateReport{
		WorkspaceID:       "hermes:architect",
		AgentSessionID:    "gw-poisoned",
		AgentTargetID:     "hermes-native",
		Provider:          "hermes",
		ProviderSessionID: "gw-poisoned",
		Origin:            "runtime",
		OccurredAtUnixMS:  1000,
	}); err != nil {
		t.Fatalf("ReportSessionState: %v", err)
	}
	if _, _, err := store.RecordTurnTransition(ctx, storesqlite.TurnTransition{
		WorkspaceID:      "hermes:architect",
		AgentSessionID:   "gw-poisoned",
		TurnID:           "turn-stuck-old",
		Phase:            storesqlite.TurnPhaseRunning,
		Origin:           storesqlite.TurnOriginUserPrompt,
		OccurredAtUnixMS: 1001,
		StartedAtUnixMS:  1001,
	}); err != nil {
		t.Fatalf("seed running turn: %v", err)
	}

	// Next bridge write (even with legacy Phase=running) must NOT 400 and must
	// clear active_turn_id so reload never shows zombie busy.
	rr := postHermesBridge(t, store, "hermes:architect", "gw-poisoned", hermesBridgeActivityRequest{
		ProviderSessionID: "gw-poisoned",
		TurnID:            "turn-new-2",
		Phase:             storesqlite.TurnPhaseRunning,
		Outcome:           storesqlite.TurnOutcomeCompleted,
		Messages: []hermesBridgeMessage{
			{
				MessageID:        "user:new-2",
				TurnID:           "turn-new-2",
				Role:             "user",
				Kind:             "text",
				Status:           "completed",
				Payload:          map[string]any{"text": "hi"},
				OccurredAtUnixMS: 2000,
			},
		},
	})
	if rr.Code != http.StatusOK {
		t.Fatalf("expected 200 after self-heal, got %d body=%s", rr.Code, rr.Body.String())
	}

	turns, err := store.ListSessionTurns(ctx, "hermes:architect", "gw-poisoned")
	if err != nil {
		t.Fatalf("ListSessionTurns: %v", err)
	}
	if len(turns) != 2 {
		t.Fatalf("turns = %d, want 2", len(turns))
	}
	for _, turn := range turns {
		if turn.Phase != storesqlite.TurnPhaseSettled {
			t.Fatalf("turn %s remained non-settled (%q)", turn.TurnID, turn.Phase)
		}
	}
	session, ok, err := store.GetSession(ctx, "hermes:architect", "gw-poisoned")
	if err != nil || !ok {
		t.Fatalf("GetSession ok=%v err=%v", ok, err)
	}
	if session.ActiveTurnID != "" {
		t.Fatalf("ActiveTurnID = %q, want empty", session.ActiveTurnID)
	}
}
