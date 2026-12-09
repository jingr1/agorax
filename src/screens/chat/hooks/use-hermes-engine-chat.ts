/**
 * Phase D: dual-subscribe Engine + coordinator overlay for Hermes 1:1.
 * List + turnBusy come only from selectHermesChatState (managed homology).
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react'
import {
  canonicalInteractionKey,
  selectEngineInteractionResponse,
  selectEngineInteractionsForSession,
  selectEngineSessionDetailHydrated,
  selectEngineSessionDetailLoading,
  selectSessionIsSubmitting,
  selectSessionMessages,
  type InteractionResponseState,
} from '@agorax/agent-activity-core'
import {
  getHermesChatRuntime,
  selectHermesChatState,
} from '@/stores/hermes-chat-runtime'
import {
  clearRememberedOpenTurn,
  getRememberedOpenTurn,
  shouldClearRememberedOpenTurn,
} from '../lib/engine-user-prompt-ingest'
import type { AgentInteractionResponseInput } from '../components/agent-interaction-panel'
import type { ChatMessage } from '../types'

/**
 * Whether to fire Tutti `session/reconcileRequested` for a still-empty session.
 * Must be once-per-empty-session: the dispatch itself updates Engine snapshot
 * and would otherwise re-enter the cold-hydrate effect forever.
 *
 * Gate key includes workspaceId: deep-link profile correction remounts the
 * Hermes runtime under `architect` (etc.) while the session id stays the same
 * — without the workspace in the key, the first empty request under `default`
 * permanently suppresses hydrate on the owning workspace.
 */
export function emptySessionReconcileGateKey(
  workspaceId: string,
  agentSessionId: string,
): string {
  return `${workspaceId.trim() || 'default'}\0${agentSessionId.trim()}`
}

export function shouldRequestEmptySessionReconcile(input: {
  workspaceId?: string | null
  agentSessionId: string | null
  liveMessageCount: number
  alreadyRequestedFor: string | null
}): { request: boolean; nextAlreadyRequestedFor: string | null } {
  const sid = input.agentSessionId?.trim() || ''
  if (!sid) {
    return { request: false, nextAlreadyRequestedFor: null }
  }
  if (input.liveMessageCount > 0) {
    return { request: false, nextAlreadyRequestedFor: null }
  }
  const gateKey = emptySessionReconcileGateKey(
    input.workspaceId ?? 'default',
    sid,
  )
  if (input.alreadyRequestedFor === gateKey) {
    return { request: false, nextAlreadyRequestedFor: gateKey }
  }
  return { request: true, nextAlreadyRequestedFor: gateKey }
}

/**
 * Whether navigating/returning to an already-cached Hermes session should
 * trigger one lightweight incremental reconcile (`needsMessages + needsState`).
 *
 * Unlike `shouldRequestEmptySessionReconcile`, this runs ONLY on mount or
 * `(workspaceId, agentSessionId)` changes (never subscribed to `engineSnapshot`)
 * so returning after a detached handoff picks up settled daemon messages
 * without re-entering on snapshot updates.
 */
export function shouldRequestCachedSessionReturnReconcile(input: {
  workspaceId?: string | null
  agentSessionId: string | null
  historyReady?: boolean
  liveMessageCount: number
  isSubmitting?: boolean
  /** Open turn / busy — mid-turn needsMessages reconcile wipes overlay live rows. */
  turnBusy?: boolean
  hasRememberedOpenTurn?: boolean
  lastRequestedFor: string | null
}): { request: boolean; nextLastRequestedFor: string | null } {
  const sid = input.agentSessionId?.trim() || ''
  if (!sid || input.historyReady === false) {
    return {
      request: false,
      nextLastRequestedFor: sid ? input.lastRequestedFor : null,
    }
  }
  const gateKey = emptySessionReconcileGateKey(
    input.workspaceId ?? 'default',
    sid,
  )
  // Empty sessions are owned by `shouldRequestEmptySessionReconcile`.
  if (input.liveMessageCount <= 0) {
    return { request: false, nextLastRequestedFor: gateKey }
  }
  // Never reconcile while this tab still owns a live turn: Tutti
  // `reconcileOptimisticMessages` drops non-terminal overlay rows (optimistic
  // user + streaming thinking), which looks like the bubble vanishing mid-turn.
  if (
    input.isSubmitting === true ||
    input.turnBusy === true ||
    input.hasRememberedOpenTurn === true
  ) {
    return { request: false, nextLastRequestedFor: gateKey }
  }
  if (input.lastRequestedFor === gateKey) {
    return { request: false, nextLastRequestedFor: gateKey }
  }
  return { request: true, nextLastRequestedFor: gateKey }
}

/**
 * Decide whether an incoming `hermes_turn_archived` SSE bus event should
 * trigger an authoritative Engine reconcile for the currently visible session.
 *
 * Detached handoff: always (this tab never saw SSE done).
 * Direct SSE tab: never — settle already stamped the overlay; a mid/late
 * needsMessages reconcile would wipe the optimistic user before daemon pages
 * land and cause "question+reply flash in together".
 * Idle other tab: reconcile only when the projected list is missing the host.
 */
export function shouldReconcileOnHermesTurnArchived(input: {
  isPortableMode: boolean
  activeSessionKey: string | null | undefined
  eventSessionKey: string | null | undefined
  detached: boolean
  localIsStreaming: boolean
  turnBusy?: boolean
  hasRememberedOpenTurn?: boolean
  eventRunId?: string | null
  existingMessageIds?: ReadonlySet<string>
}): boolean {
  if (input.isPortableMode) return false
  const active = input.activeSessionKey?.trim() || ''
  const target = input.eventSessionKey?.trim() || ''
  if (!active || !target || active !== target) return false
  if (input.detached) {
    // Still refuse while this tab somehow owns a live stream for the session.
    if (
      input.localIsStreaming ||
      input.turnBusy === true ||
      input.hasRememberedOpenTurn === true
    ) {
      return false
    }
    return true
  }
  // Same-tab direct SSE path: do not authoritative-replace on archive.
  // Multi-tab idle viewers pick up the turn via return-reconcile / reconnect.
  return false
}

/**
 * Whether `/api/events` reconnect should trigger an incremental Hermes reconcile.
 * Must stay off during an open turn — reconnect after Vite HMR / proxy blips
 * used to wipe overlay user+thinking mid-stream.
 */
export function shouldReconcileOnHermesEventsReconnect(input: {
  isPortableMode: boolean
  activeSessionKey: string | null | undefined
  localIsStreaming: boolean
  turnBusy?: boolean
  hasRememberedOpenTurn?: boolean
}): boolean {
  if (input.isPortableMode) return false
  const sid = input.activeSessionKey?.trim() || ''
  if (!sid || sid === 'new' || sid === 'main') return false
  if (
    input.localIsStreaming ||
    input.turnBusy === true ||
    input.hasRememberedOpenTurn === true
  ) {
    return false
  }
  return true
}

export function useHermesEngineChatState(input: {
  workspaceId: string
  agentSessionId: string | null
  profileName?: string | null
  /** UI optimistic sending — OR'd with Engine selectSessionIsSubmitting. */
  isSubmitting?: boolean
  /**
   * Gateway/RQ history. Daemon-canonical pages do not replace Engine (Tutti
   * authoritative reconcile owns that). External msg-* may still identity-merge.
   */
  historyMessages?: readonly ChatMessage[]
  historyReady?: boolean
}) {
  const workspaceId = input.workspaceId.trim() || 'default'
  const runtime = getHermesChatRuntime(workspaceId, {
    profileName: input.profileName,
  })

  const engineSnapshot = useSyncExternalStore(
    (listener) => runtime.engine.subscribe(listener),
    () => runtime.engine.getSnapshot(),
    () => runtime.engine.getSnapshot(),
  )

  const overlayEpochRef = useRef(0)
  const overlayEpoch = useSyncExternalStore(
    (listener) =>
      runtime.coordinator.subscribe(() => {
        overlayEpochRef.current += 1
        listener()
      }),
    () => overlayEpochRef.current,
    () => overlayEpochRef.current,
  )

  const agentSessionId = input.agentSessionId?.trim() || null
  const agentSessionIdRef = useRef(agentSessionId)
  agentSessionIdRef.current = agentSessionId

  const chatState = useMemo(() => {
    void overlayEpoch
    const sessionMessages = agentSessionId
      ? runtime.coordinator.project(runtime.projectSnapshot(engineSnapshot))
          .sessionMessagesById[agentSessionId]
      : undefined
    const engineSubmitting = agentSessionId
      ? selectSessionIsSubmitting(engineSnapshot, agentSessionId)
      : false
    return selectHermesChatState(engineSnapshot, agentSessionId, {
      sessionMessages,
      isSubmitting: input.isSubmitting === true || engineSubmitting,
    })
  }, [
    engineSnapshot,
    overlayEpoch,
    runtime,
    agentSessionId,
    input.isSubmitting,
  ])

  const interactionResponses = useMemo(() => {
    const result: Record<
      string,
      Pick<InteractionResponseState, 'status' | 'errorMessage'> | undefined
    > = {}
    if (!agentSessionId) return result
    for (const interaction of selectEngineInteractionsForSession(
      engineSnapshot,
      agentSessionId,
    )) {
      const response = selectEngineInteractionResponse(
        engineSnapshot,
        agentSessionId,
        interaction.turnId,
        interaction.requestId,
      )
      result[
        canonicalInteractionKey(
          agentSessionId,
          interaction.turnId,
          interaction.requestId,
        )
      ] = response
        ? {
            status: response.status,
            errorMessage: response.errorMessage,
          }
        : undefined
    }
    return result
  }, [engineSnapshot, agentSessionId])

  const respondToInteraction = useCallback(
    async (input: AgentInteractionResponseInput) => {
      const sid = agentSessionIdRef.current
      if (!sid) {
        throw new Error('Interaction response was not accepted')
      }
      if (
        !runtime.engine.submitInteractionResponse({
          agentSessionId: sid,
          ...input,
        })
      ) {
        throw new Error('Interaction response was not accepted')
      }
    },
    [runtime],
  )

  // Cold / reconnect: Tutti session reconcile (executor), not RQ whole-page
  // replace on turnBusy=false.
  //
  // Gate: request once per empty session. `requestSessionReconcile` always
  // dispatches → new engineSnapshot → this effect would otherwise loop and
  // trip React "Maximum update depth exceeded" (empty mapped Hermes history).
  const emptyReconcileRequestedForRef = useRef<string | null>(null)
  useEffect(() => {
    const sid = agentSessionId
    if (!sid || input.historyReady === false) {
      if (!sid) emptyReconcileRequestedForRef.current = null
      return
    }
    runtime.ensureSessionHydrated(sid)
    const live = selectSessionMessages(engineSnapshot, sid)
    const gate = shouldRequestEmptySessionReconcile({
      workspaceId,
      agentSessionId: sid,
      liveMessageCount: live.length,
      alreadyRequestedFor: emptyReconcileRequestedForRef.current,
    })
    emptyReconcileRequestedForRef.current = gate.nextAlreadyRequestedFor
    if (!gate.request) return
    runtime.requestSessionReconcile(sid, {
      needsMessages: true,
      needsState: true,
    })
  }, [agentSessionId, engineSnapshot, input.historyReady, runtime, workspaceId])

  // Returning to an already-cached Hermes session (e.g. navigated away while a
  // turn ran in detached handoff and came back after it settled): run one
  // incremental reconcile per mount / session switch. Intentionally NOT
  // dependent on `engineSnapshot` to prevent snapshot re-entry loops.
  const returnReconcileRequestedForRef = useRef<string | null>(null)
  const isSubmittingRef = useRef(input.isSubmitting === true)
  isSubmittingRef.current = input.isSubmitting === true
  useEffect(() => {
    const sid = agentSessionId
    if (!sid || input.historyReady === false) {
      if (!sid) returnReconcileRequestedForRef.current = null
      return
    }
    runtime.ensureSessionHydrated(sid)
    const snap = runtime.engine.getSnapshot()
    const live = selectSessionMessages(snap, sid)
    const gate = shouldRequestCachedSessionReturnReconcile({
      workspaceId,
      agentSessionId: sid,
      historyReady: input.historyReady,
      liveMessageCount: live.length,
      isSubmitting: isSubmittingRef.current,
      turnBusy: selectHermesChatState(snap, sid).turnBusy,
      hasRememberedOpenTurn: getRememberedOpenTurn(sid) !== null,
      lastRequestedFor: returnReconcileRequestedForRef.current,
    })
    returnReconcileRequestedForRef.current = gate.nextLastRequestedFor
    if (!gate.request) return
    runtime.requestSessionReconcile(sid, {
      needsMessages: true,
      needsState: true,
    })
  }, [agentSessionId, input.historyReady, runtime, workspaceId])

  // External weak-id RQ only — daemon-canonical history no-ops inside runtime.
  useEffect(() => {
    const sid = agentSessionId
    if (!sid || input.historyReady === false) return
    if (!input.historyMessages) return
    runtime.ensureSessionHydrated(sid)
    runtime.reconcileHistory(sid, input.historyMessages)
  }, [agentSessionId, input.historyMessages, input.historyReady, runtime])

  // Drop open-turn nonce when *this* turn settles (or orphan after remount).
  // Do not clear on an arbitrary prior settled latestTurn during the
  // ingest→activeTurn gap — shouldClearRememberedOpenTurn owns that race.
  useEffect(() => {
    const sid = agentSessionId
    if (!sid) return
    const remembered = getRememberedOpenTurn(sid)
    if (!remembered) return
    if (
      shouldClearRememberedOpenTurn({
        remembered,
        activeTurn: chatState.activeTurn,
        latestTurn: chatState.latestTurn,
      })
    ) {
      clearRememberedOpenTurn(sid)
    }
  }, [
    agentSessionId,
    chatState.activeTurn,
    chatState.latestTurn?.phase,
    chatState.latestTurn?.turnId,
  ])

  const reconcileLoading = agentSessionId
    ? selectEngineSessionDetailLoading(engineSnapshot, agentSessionId)
    : false
  const reconcileHydrated = agentSessionId
    ? selectEngineSessionDetailHydrated(engineSnapshot, agentSessionId)
    : false

  return {
    runtime,
    chatState,
    engineSnapshot,
    overlayEpoch,
    interactionResponses,
    respondToInteraction,
    reconcileLoading,
    reconcileHydrated,
  }
}
