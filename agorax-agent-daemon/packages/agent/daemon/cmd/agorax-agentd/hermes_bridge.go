package main

import (
	"encoding/json"
	"net/http"
	"strings"
	"time"

	storesqlite "agorax.local/agent-daemon/packages/agent/store-sqlite"
)

// Hermes bridge: Gateway remains the execution surface; daemon agent.db owns
// display-canonical Session/Turn/Message archive rows (Managed-homologous
// identity). Hermes live turn state lives on Gateway/SSE, so bridge writes
// never leave live non-settled turns that could poison future turns with 400
// "already has live turn" or show a zombie activeTurn after reload.

type hermesBridgeMessage struct {
	MessageID         string         `json:"messageId"`
	TurnID            string         `json:"turnId"`
	Role              string         `json:"role"`
	Kind              string         `json:"kind"`
	Status            string         `json:"status"`
	Payload           map[string]any `json:"payload"`
	OccurredAtUnixMS  int64          `json:"occurredAtUnixMs"`
	StartedAtUnixMS   int64          `json:"startedAtUnixMs"`
	CompletedAtUnixMS int64          `json:"completedAtUnixMs"`
}

type hermesBridgeActivityRequest struct {
	ProviderSessionID string                `json:"providerSessionId"`
	Title             string                `json:"title"`
	TurnID            string                `json:"turnId"`
	Phase             string                `json:"phase"`
	Outcome           string                `json:"outcome"`
	BatchImport       bool                  `json:"batchImport"`
	Messages          []hermesBridgeMessage `json:"messages"`
}

type hermesTurnArchiveSpec struct {
	turnID           string
	outcome          string
	startedAtUnixMS  int64
	occurredAtUnixMS int64
}

func normalizeHermesBridgeOutcome(outcome string) string {
	switch strings.TrimSpace(outcome) {
	case storesqlite.TurnOutcomeFailed:
		return storesqlite.TurnOutcomeFailed
	case storesqlite.TurnOutcomeCanceled:
		return storesqlite.TurnOutcomeCanceled
	case storesqlite.TurnOutcomeInterrupted:
		return storesqlite.TurnOutcomeInterrupted
	default:
		return storesqlite.TurnOutcomeCompleted
	}
}

func handleHermesBridgeActivity(store *storesqlite.Store) http.HandlerFunc {
	return func(response http.ResponseWriter, request *http.Request) {
		if store == nil {
			writeJSON(response, http.StatusServiceUnavailable, map[string]string{
				"error": "canonical store unavailable",
			})
			return
		}
		workspaceID := strings.TrimSpace(request.PathValue("workspaceID"))
		agentSessionID := strings.TrimSpace(request.PathValue("agentSessionID"))
		if workspaceID == "" || agentSessionID == "" {
			writeJSON(response, http.StatusBadRequest, map[string]string{
				"error": "workspaceId and agentSessionId are required",
			})
			return
		}
		var input hermesBridgeActivityRequest
		if err := json.NewDecoder(request.Body).Decode(&input); err != nil {
			writeJSON(response, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		ctx := request.Context()
		now := time.Now().UnixMilli()
		providerSessionID := strings.TrimSpace(input.ProviderSessionID)
		if providerSessionID == "" {
			providerSessionID = agentSessionID
		}
		turnID := strings.TrimSpace(input.TurnID)
		outcome := normalizeHermesBridgeOutcome(input.Outcome)

		if _, err := store.ReportSessionState(ctx, storesqlite.SessionStateReport{
			WorkspaceID:       workspaceID,
			AgentSessionID:    agentSessionID,
			AgentTargetID:     "hermes-native",
			Provider:          "hermes",
			ProviderSessionID: providerSessionID,
			Title:             strings.TrimSpace(input.Title),
			Origin:            "runtime",
			OccurredAtUnixMS:  now,
		}); err != nil {
			writeJSON(response, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}

		// Self-heal any legacy/stale non-settled Hermes turns so a prior crash
		// or aborted turn can never poison this session with "already has live
		// turn" 400 or leave a zombie activeTurn on reload.
		existingTurns, err := store.ListSessionTurns(ctx, workspaceID, agentSessionID)
		if err != nil {
			writeJSON(response, http.StatusInternalServerError, map[string]string{"error": err.Error()})
			return
		}
		settledExisting := make(map[string]struct{}, len(existingTurns))
		for _, existing := range existingTurns {
			if existing.Phase == storesqlite.TurnPhaseSettled {
				settledExisting[existing.TurnID] = struct{}{}
				continue
			}
			staleOutcome := storesqlite.TurnOutcomeInterrupted
			if existing.TurnID == turnID && turnID != "" {
				staleOutcome = outcome
			}
			if _, _, err := store.RecordTurnTransition(ctx, storesqlite.TurnTransition{
				WorkspaceID:      workspaceID,
				AgentSessionID:   agentSessionID,
				TurnID:           existing.TurnID,
				Phase:            storesqlite.TurnPhaseSettled,
				Outcome:          staleOutcome,
				Origin:           storesqlite.TurnOriginUserPrompt,
				OccurredAtUnixMS: now,
				StartedAtUnixMS:  existing.StartedAtUnixMS,
				SettledAtUnixMS:  now,
			}); err != nil {
				writeJSON(response, http.StatusBadRequest, map[string]string{"error": err.Error()})
				return
			}
			settledExisting[existing.TurnID] = struct{}{}
		}

		updates := make([]storesqlite.MessageUpdate, 0, len(input.Messages))
		turnOrder := make([]string, 0, 8)
		turnSpecs := make(map[string]*hermesTurnArchiveSpec, 8)
		ensureTurnSpec := func(tid string, occurred int64, turnOutcome string) {
			if tid == "" {
				return
			}
			spec, ok := turnSpecs[tid]
			if !ok {
				spec = &hermesTurnArchiveSpec{
					turnID:           tid,
					outcome:          turnOutcome,
					startedAtUnixMS:  occurred,
					occurredAtUnixMS: occurred,
				}
				turnSpecs[tid] = spec
				turnOrder = append(turnOrder, tid)
				return
			}
			if occurred > 0 && (spec.startedAtUnixMS <= 0 || occurred < spec.startedAtUnixMS) {
				spec.startedAtUnixMS = occurred
			}
			if occurred > spec.occurredAtUnixMS {
				spec.occurredAtUnixMS = occurred
			}
		}

		for _, message := range input.Messages {
			messageID := strings.TrimSpace(message.MessageID)
			if messageID == "" {
				continue
			}
			msgTurn := strings.TrimSpace(message.TurnID)
			if msgTurn == "" {
				msgTurn = turnID
			}
			role := strings.TrimSpace(message.Role)
			if role == "" {
				role = "assistant"
			}
			kind := strings.TrimSpace(message.Kind)
			if kind == "" {
				kind = "text"
			}
			status := strings.TrimSpace(message.Status)
			if status == "" {
				status = "completed"
			}
			occurred := message.OccurredAtUnixMS
			if occurred <= 0 {
				occurred = now
			}
			updates = append(updates, storesqlite.MessageUpdate{
				MessageID:         messageID,
				TurnID:            msgTurn,
				Role:              role,
				Kind:              kind,
				Status:            status,
				Payload:           message.Payload,
				OccurredAtUnixMS:  occurred,
				StartedAtUnixMS:   message.StartedAtUnixMS,
				CompletedAtUnixMS: message.CompletedAtUnixMS,
			})
			if input.BatchImport || turnID == "" {
				ensureTurnSpec(msgTurn, occurred, storesqlite.TurnOutcomeCompleted)
			}
		}

		if turnID != "" && !input.BatchImport {
			ensureTurnSpec(turnID, now, outcome)
		}

		// Record all settled turns first (ReportSessionMessages validates turn
		// existence), then persist all messages in one SQLite transaction.
		settledTurns := 0
		for _, tid := range turnOrder {
			if _, already := settledExisting[tid]; already {
				continue
			}
			spec := turnSpecs[tid]
			ts := spec.occurredAtUnixMS
			if ts <= 0 {
				ts = now
			}
			started := spec.startedAtUnixMS
			if started <= 0 {
				started = ts
			}
			if _, _, err := store.RecordTurnTransition(ctx, storesqlite.TurnTransition{
				WorkspaceID:      workspaceID,
				AgentSessionID:   agentSessionID,
				TurnID:           tid,
				Phase:            storesqlite.TurnPhaseSettled,
				Outcome:          spec.outcome,
				Origin:           storesqlite.TurnOriginUserPrompt,
				OccurredAtUnixMS: ts,
				StartedAtUnixMS:  started,
				SettledAtUnixMS:  ts,
			}); err != nil {
				writeJSON(response, http.StatusBadRequest, map[string]string{"error": err.Error()})
				return
			}
			settledTurns++
		}

		latestVersion := uint64(0)
		accepted := 0
		if len(updates) > 0 {
			result, err := store.ReportSessionMessages(ctx, storesqlite.SessionMessageReport{
				WorkspaceID:    workspaceID,
				AgentSessionID: agentSessionID,
				Origin:         "runtime",
				Provider:       "hermes",
				Messages:       updates,
			})
			if err != nil {
				writeJSON(response, http.StatusBadRequest, map[string]string{"error": err.Error()})
				return
			}
			latestVersion = result.LatestVersion
			accepted = result.AcceptedCount
		}

		writeJSON(response, http.StatusOK, map[string]any{
			"workspaceId":    workspaceID,
			"agentSessionId": agentSessionID,
			"acceptedCount":  accepted,
			"latestVersion":  latestVersion,
			"settledTurns":   settledTurns,
		})
	}
}
