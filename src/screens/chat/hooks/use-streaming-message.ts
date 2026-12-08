import { useCallback, useEffect, useRef, useState } from 'react'
import type { ChatAttachment, ChatMessage } from '../types'
import { useChatStore } from '@/stores/chat-store'
import {
  getHermesChatRuntime,
  notifyHermesSendCompleted,
  waitForHermesSendCompleted,
} from '@/stores/hermes-chat-runtime'
import { assistantMessageIdForRun } from '@/lib/chat-turn-identity'
import { pushActivity } from '@/components/inspector/activity-store'
import { clearRememberedOpenTurn } from '../lib/engine-user-prompt-ingest'
import { readCachedActiveProfile } from './use-profiles'

/**
 * Determine whether a stream-resolved session key change should trigger
 * onSessionResolved (which navigates the route). Only bootstrap keys
 * ("new", "main") should promote a backend-returned session ID to the
 * Workspace route identity. Concrete sessions must never be overridden
 * by a backend-derived api-* ID — that causes session splits (#297).
 */
export function shouldResolveStreamSession({
  requestedSessionKey,
  currentSessionKey,
  resolvedSessionKey,
  pinMainSession = false,
}: {
  requestedSessionKey: string
  currentSessionKey: string
  resolvedSessionKey: string
  pinMainSession?: boolean
}): boolean {
  // No change → nothing to resolve
  if (resolvedSessionKey === currentSessionKey) return false
  // "new" should resolve once to a concrete session.
  if (requestedSessionKey === 'new') return true
  // "main" only stays pinned when the current route is intentionally bound to
  // the portable Workspace session in zero-fork mode.
  if (requestedSessionKey === 'main') return !pinMainSession
  // Concrete session → never promote a different backend ID
  return false
}

type StreamingState = {
  isStreaming: boolean
  streamingMessageId: string | null
  streamingText: string
  streamingRunId: string | null
  error: string | null
}

type StreamLifecyclePhase =
  | 'idle'
  | 'requesting'
  | 'accepted'
  | 'active'
  | 'handoff'
  | 'complete'
  | 'error'

type StreamChunk = {
  text?: string
  delta?: string
  content?: string
  chunk?: string
}

type StepUsagePayload = {
  inputTokens?: number
  outputTokens?: number
  cacheRead?: number
  cacheWrite?: number
  contextPercent?: number
  model?: string
}

type PortableHistoryMessage = {
  role: string
  content: string
}

type UseStreamingMessageOptions = {
  pinMainSession?: boolean
  onStarted?: (payload: { runId: string | null }) => void
  onChunk?: (text: string, fullText: string) => void
  onComplete?: (message: ChatMessage) => void
  onError?: (error: string) => void
  onThinking?: (thinking: string) => void
  onTool?: (tool: unknown) => void
  onMessageAccepted?: (
    sessionKey: string,
    friendlyId: string,
    clientId: string,
  ) => void
  onAbort?: () => void
  onSessionResolved?: (payload: {
    sessionKey: string
    friendlyId: string
  }) => void
  acceptedTimeoutMs?: number
  handoffTimeoutMs?: number
}

export function useStreamingMessage(options: UseStreamingMessageOptions = {}) {
  const {
    pinMainSession = false,
    onStarted,
    onChunk,
    onComplete,
    onError,
    onThinking,
    onTool,
    onMessageAccepted,
    onAbort,
    onSessionResolved,
    acceptedTimeoutMs,
    handoffTimeoutMs,
  } = options

  const [state, setState] = useState<StreamingState>({
    isStreaming: false,
    streamingMessageId: null,
    streamingText: '',
    streamingRunId: null,
    error: null,
  })

  const eventSourceRef = useRef<AbortController | null>(null)
  const fullTextRef = useRef<string>('')
  const renderedTextRef = useRef<string>('')
  const targetTextRef = useRef<string>('')
  const frameRef = useRef<number | null>(null)
  const finishedRef = useRef(false)
  const thinkingRef = useRef<string>('')
  const activeRunIdRef = useRef<string | null>(null)
  const delayedUnregisterTimerRef = useRef<ReturnType<
    typeof setTimeout
  > | null>(null)
  const activeSessionKeyRef = useRef<string>('main')
  // Monotonically increasing token. Each call to startStreaming bumps this so
  // any in-flight processStream loop (or pending microtask processing chunks
  // it has already read into the SSE buffer) can detect that it's stale and
  // refuse to dispatch its events. Without this, chunks from an aborted stream
  // can still write into the new session's chat history during the brief
  // window between abort() and the underlying fetch reader actually stopping.
  // See #297 (cross-session response contamination).
  const streamGenerationRef = useRef<number>(0)
  const lifecyclePhaseRef = useRef<StreamLifecyclePhase>('idle')
  const acceptedAtRef = useRef<number | null>(null)
  const lastActivityAtRef = useRef<number | null>(null)
  const handoffTimerRef = useRef<number | null>(null)
  const stepUsageRef = useRef<StepUsagePayload>({})
  // Captures the sessionKey the caller requested at stream-start time so
  // SSE `started` events can decide whether a backend-returned session ID
  // should be promoted to the route identity. Prevents concrete sessions
  // from being overridden by api-* derivations (#297).
  const requestedSessionKeyRef = useRef<string>('')

  const registerSendStreamRun = useChatStore((s) => s.registerSendStreamRun)
  const unregisterSendStreamRun = useChatStore((s) => s.unregisterSendStreamRun)
  const processStoreEvent = useChatStore((s) => s.processEvent)
  const clearStreamingSession = useChatStore((s) => s.clearStreamingSession)

  const ACCEPTED_NO_ACTIVITY_TIMEOUT_MS = acceptedTimeoutMs ?? 120_000
  const HANDOFF_NO_ACTIVITY_TIMEOUT_MS = handoffTimeoutMs ?? 300_000

  const stopFrame = useCallback(() => {
    if (frameRef.current !== null) {
      window.cancelAnimationFrame(frameRef.current)
      frameRef.current = null
    }
  }, [])

  const clearHandoffTimer = useCallback(() => {
    if (handoffTimerRef.current !== null) {
      window.clearTimeout(handoffTimerRef.current)
      handoffTimerRef.current = null
    }
  }, [])

  const clearSendStreamRun = useCallback(() => {
    if (activeRunIdRef.current) {
      unregisterSendStreamRun(activeRunIdRef.current)
      activeRunIdRef.current = null
    }
  }, [unregisterSendStreamRun])

  const resetActiveStreamState = useCallback(
    (nextSessionKey?: string) => {
      stopFrame()
      clearHandoffTimer()
      clearSendStreamRun()
      // Cancel any delayed unregister from a previous run
      if (delayedUnregisterTimerRef.current) {
        clearTimeout(delayedUnregisterTimerRef.current)
        delayedUnregisterTimerRef.current = null
      }
      clearStreamingSession(activeSessionKeyRef.current)
      if (nextSessionKey) {
        activeSessionKeyRef.current = nextSessionKey
      }
      fullTextRef.current = ''
      renderedTextRef.current = ''
      targetTextRef.current = ''
      thinkingRef.current = ''
      stepUsageRef.current = {}
      lifecyclePhaseRef.current = 'idle'
      acceptedAtRef.current = null
      lastActivityAtRef.current = null
      setState({
        isStreaming: false,
        streamingMessageId: null,
        streamingText: '',
        streamingRunId: null,
        error: null,
      })
    },
    [clearHandoffTimer, clearSendStreamRun, clearStreamingSession, stopFrame],
  )

  const markActivity = useCallback(() => {
    lastActivityAtRef.current = Date.now()
    if (
      lifecyclePhaseRef.current === 'accepted' ||
      lifecyclePhaseRef.current === 'requesting' ||
      lifecyclePhaseRef.current === 'handoff'
    ) {
      lifecyclePhaseRef.current = 'active'
    }
  }, [])

  const markAccepted = useCallback(() => {
    const now = Date.now()
    acceptedAtRef.current = now
    lastActivityAtRef.current = now
    lifecyclePhaseRef.current = 'accepted'
  }, [])

  const markFailed = useCallback(
    (message: string) => {
      if (finishedRef.current) return
      finishedRef.current = true
      eventSourceRef.current = null
      stopFrame()
      lifecyclePhaseRef.current = 'error'
      clearHandoffTimer()
      clearSendStreamRun()
      const failedSessionKey = activeSessionKeyRef.current
      clearStreamingSession(failedSessionKey)
      if (failedSessionKey) clearRememberedOpenTurn(failedSessionKey)
      setState((prev) => ({
        ...prev,
        isStreaming: false,
        error: message,
      }))
      onError?.(message)
      useChatStore.getState().setHeartbeatActivity(null)
    },
    [
      clearHandoffTimer,
      clearSendStreamRun,
      clearStreamingSession,
      onError,
      stopFrame,
    ],
  )

  const schedulePostAcceptanceTimeout = useCallback(
    (reason: 'accepted' | 'handoff') => {
      clearHandoffTimer()
      const timeoutMs =
        reason === 'handoff'
          ? HANDOFF_NO_ACTIVITY_TIMEOUT_MS
          : ACCEPTED_NO_ACTIVITY_TIMEOUT_MS
      handoffTimerRef.current = window.setTimeout(() => {
        if (finishedRef.current) return
        if (
          lifecyclePhaseRef.current !== 'accepted' &&
          lifecyclePhaseRef.current !== 'handoff'
        ) {
          return
        }
        if (reason === 'handoff') {
          const store = useChatStore.getState()
          const streamingState =
            store.streamingState.get(activeSessionKeyRef.current) ?? null
          const lastEventTimestamp = store.lastEventAt
          if (
            streamingState !== null ||
            (lastEventTimestamp > 0 &&
              Date.now() - lastEventTimestamp < timeoutMs)
          ) {
            schedulePostAcceptanceTimeout(reason)
            return
          }
        }
        const lastActivityAt =
          lastActivityAtRef.current ?? acceptedAtRef.current
        if (lastActivityAt && Date.now() - lastActivityAt < timeoutMs - 250) {
          schedulePostAcceptanceTimeout(reason)
          return
        }
        markFailed(
          reason === 'handoff'
            ? 'Run stalled after handoff'
            : 'No activity received after message was accepted',
        )
      }, timeoutMs)
    },
    [clearHandoffTimer, markFailed],
  )

  const transitionToHandoff = useCallback(() => {
    if (finishedRef.current) return
    lifecyclePhaseRef.current = 'handoff'
    clearSendStreamRun()
    clearHandoffTimer()
    stopFrame()
    setState((prev) => ({
      ...prev,
      isStreaming: false,
    }))
    schedulePostAcceptanceTimeout('handoff')
  }, [
    clearHandoffTimer,
    clearSendStreamRun,
    schedulePostAcceptanceTimeout,
    stopFrame,
  ])

  useEffect(
    function keepAcceptedRunAliveOnUnmount() {
      return function cleanup() {
        if (!eventSourceRef.current || finishedRef.current) return

        // Navigating away from Chat unmounts this hook. Previously this cleanup
        // aborted /api/send-stream and reset the local stream state, which made
        // the UI look like Hermes stopped thinking. Leave the accepted request
        // alive instead: the server-side route deliberately keeps the upstream
        // Hermes run alive after the browser reader is cancelled, and the
        // persisted waiting/session state lets the screen recover from history
        // or active-run polling when the user comes back.
        lifecyclePhaseRef.current = 'handoff'
        clearSendStreamRun()
        clearHandoffTimer()
        stopFrame()
      }
    },
    [clearHandoffTimer, clearSendStreamRun, stopFrame],
  )

  const pushTargetText = useCallback(
    (target: string) => {
      fullTextRef.current = target
      targetTextRef.current = target

      if (
        renderedTextRef.current.length > target.length ||
        !target.startsWith(renderedTextRef.current)
      ) {
        renderedTextRef.current = ''
      }

      if (frameRef.current !== null) return

      const tick = () => {
        const current = renderedTextRef.current
        const nextTarget = targetTextRef.current

        if (current === nextTarget) {
          frameRef.current = null
          return
        }

        const remaining = nextTarget.length - current.length
        const step = remaining > 48 ? Math.ceil(remaining / 6) : 1
        const nextLength = Math.min(nextTarget.length, current.length + step)
        const nextText = nextTarget.slice(0, nextLength)
        const delta = nextText.slice(current.length)

        renderedTextRef.current = nextText
        setState((prev) => ({
          ...prev,
          streamingText: nextText,
        }))

        if (delta) {
          onChunk?.(delta, nextText)
        }

        frameRef.current = window.requestAnimationFrame(tick)
      }

      frameRef.current = window.requestAnimationFrame(tick)
    },
    [onChunk],
  )

  const finishStream = useCallback(
    (payload?: unknown) => {
      if (finishedRef.current) return
      finishedRef.current = true
      eventSourceRef.current = null
      stopFrame()
      lifecyclePhaseRef.current = 'complete'
      clearHandoffTimer()
      // Delay runId unregistration so chat-events dedup continues filtering
      // for a few seconds after completion — prevents late duplicate messages
      if (delayedUnregisterTimerRef.current) {
        clearTimeout(delayedUnregisterTimerRef.current)
        delayedUnregisterTimerRef.current = null
      }
      const completedRunId = activeRunIdRef.current
      if (completedRunId) {
        activeRunIdRef.current = null
        delayedUnregisterTimerRef.current = setTimeout(() => {
          delayedUnregisterTimerRef.current = null
          unregisterSendStreamRun(completedRunId)
        }, 5000)
      }

      const sessionKey = activeSessionKeyRef.current
      // Composer queue gate reads rememberedOpenTurn — clear on terminal
      // stream even if Engine effect missed the settle edge.
      if (sessionKey) clearRememberedOpenTurn(sessionKey)
      const liveStreaming = useChatStore.getState().getStreamingState(sessionKey)
      // Prefer refs; fall back to store write-through (SSE may have filled the
      // durable row while fullTextRef lagged after Engine port pump).
      const finalText =
        fullTextRef.current.trim() || liveStreaming?.text?.trim() || ''
      const thinking =
        thinkingRef.current.trim() || liveStreaming?.thinking?.trim() || ''
      renderedTextRef.current = finalText
      targetTextRef.current = finalText
      fullTextRef.current = finalText
      thinkingRef.current = thinking

      setState((prev) => ({
        ...prev,
        isStreaming: false,
        streamingText: finalText,
        streamingRunId: null,
      }))

      const durableId = liveStreaming?.messageId?.trim() || null
      const message: ChatMessage = {
        role: 'assistant',
        content: [
          ...(thinking ? [{ type: 'thinking' as const, thinking }] : []),
          { type: 'text' as const, text: finalText },
        ],
        timestamp: Date.now(),
        __streamingStatus: 'complete',
        ...(durableId ? { id: durableId, messageId: durableId } : {}),
        ...stepUsageRef.current,
        ...(payload as Record<string, unknown>),
      }

      // Prefer live streamingState. If a premature empty SSE `done` cleared it
      // before refs were flushed, still settle when we have final text/thinking
      // so Working is not replaced by a blank gap.
      const stillLive = useChatStore.getState().getStreamingState(sessionKey)
      const hasFinalContent = Boolean(finalText.trim() || thinking.trim())
      if (stillLive) {
        processStoreEvent({
          type: 'done',
          state: 'complete',
          message,
          runId: completedRunId ?? stillLive.runId ?? undefined,
          sessionKey,
          transport: 'send-stream',
        })
      } else if (hasFinalContent) {
        const settleId =
          durableId ||
          (completedRunId
            ? assistantMessageIdForRun(completedRunId, sessionKey)
            : null)
        if (settleId) {
          processStoreEvent({
            type: 'done',
            state: 'complete',
            message: {
              ...message,
              id: settleId,
              messageId: settleId,
            },
            runId: completedRunId ?? undefined,
            sessionKey,
            transport: 'send-stream',
          })
        }
      }

      onComplete?.(message)
      useChatStore.getState().setHeartbeatActivity(null)
    },
    [
      clearHandoffTimer,
      onComplete,
      processStoreEvent,
      stopFrame,
      unregisterSendStreamRun,
    ],
  )

  const processEvent = useCallback(
    (event: string, data: unknown) => {
      const payload = data as Record<string, unknown>

      // [DEBUG TUI] Log every SSE event so we can see whether tool.* events arrive
      // from Hermes Agent through Workspace. Toggle off by setting
      // localStorage.removeItem('hermes:debug:sse')
      if (
        typeof window !== 'undefined' &&
        window.localStorage?.getItem('hermes:debug:sse') === '1'
      ) {
        console.log(
          '[hermes-sse]',
          event,
          (payload?.name as string) || '',
          (payload?.phase as string) || '',
          payload,
        )
      }

      // hb_signal/keepalive: mark liveness only. `heartbeat` still enters the
      // switch so setHeartbeatActivity can update the delayed activity feed —
      // returning here left that UI path dead while the empty gap was open.
      if (
        event === 'hb_signal' ||
        event === 'keepalive' ||
        event === 'ping'
      ) {
        markActivity()
        return
      }
      if (event === 'heartbeat') {
        markActivity()
      }

      switch (event) {
        case 'started': {
          const resolvedSessionKey =
            typeof payload.sessionKey === 'string' && payload.sessionKey.trim()
              ? payload.sessionKey.trim()
              : activeSessionKeyRef.current
          const resolvedFriendlyId =
            typeof payload.friendlyId === 'string' && payload.friendlyId.trim()
              ? payload.friendlyId.trim()
              : resolvedSessionKey
          if (resolvedSessionKey !== activeSessionKeyRef.current) {
            // Guard: only promote backend session IDs for bootstrap keys.
            // Concrete Workspace sessions must never be overridden (#297).
            if (
              shouldResolveStreamSession({
                requestedSessionKey: requestedSessionKeyRef.current,
                currentSessionKey: activeSessionKeyRef.current,
                resolvedSessionKey,
              })
            ) {
              activeSessionKeyRef.current = resolvedSessionKey
              onSessionResolved?.({
                sessionKey: resolvedSessionKey,
                friendlyId: resolvedFriendlyId,
              })
            }
          }
          // Register runId so chat-events skips duplicate chunks for this run
          const runId = payload.runId as string | undefined
          if (runId) {
            activeRunIdRef.current = runId
            registerSendStreamRun(runId)
            const durableId =
              typeof payload.messageId === 'string' && payload.messageId.trim()
                ? payload.messageId.trim()
                : `assistant:${runId}`
            setState((prev) =>
              prev.streamingRunId === runId &&
              prev.streamingMessageId === durableId
                ? prev
                : {
                    ...prev,
                    streamingRunId: runId,
                    streamingMessageId: prev.streamingMessageId || durableId,
                  },
            )
            // Portable write-through host — only after runId (never pending).
            const live = useChatStore.getState().getStreamingState(
              activeSessionKeyRef.current,
            )
            if (!live?.messageId) {
              useChatStore.getState().beginStreamingTurn({
                sessionKey: activeSessionKeyRef.current,
                messageId: durableId,
                runId,
              })
            }
          }
          markActivity()
          pushActivity({
            type: 'assistant_start',
            time: new Date().toLocaleTimeString(),
            text: 'Assistant started',
          })
          // Allocate the durable assistant row immediately (Tutti write-through).
          processStoreEvent({
            type: 'chunk',
            text: '',
            runId: runId ?? undefined,
            sessionKey: activeSessionKeyRef.current,
            transport: 'send-stream',
          })
          onStarted?.({ runId: runId ?? null })
          break
        }
        case 'assistant': {
          const text = (payload as { text?: string }).text ?? ''
          if (text) {
            markActivity()
            processStoreEvent({
              type: 'chunk',
              text,
              runId: activeRunIdRef.current ?? undefined,
              sessionKey: activeSessionKeyRef.current,
              transport: 'send-stream',
            })
            pushTargetText(text)
          }
          break
        }
        case 'chunk': {
          const chunk = payload as StreamChunk
          const fullReplace =
            (chunk as Record<string, unknown>).fullReplace === true
          const newText =
            chunk.delta ?? chunk.text ?? chunk.content ?? chunk.chunk ?? ''
          if (newText) {
            markActivity()
            const accumulated = fullReplace
              ? newText
              : fullTextRef.current + newText
            pushTargetText(accumulated)
            processStoreEvent({
              type: 'chunk',
              text: accumulated,
              fullReplace: true,
              runId: activeRunIdRef.current ?? undefined,
              sessionKey: activeSessionKeyRef.current,
              transport: 'send-stream',
            })
          }
          break
        }
        case 'thinking': {
          const thinking =
            (payload as { text?: string; thinking?: string }).text ??
            (payload as { thinking?: string }).thinking ??
            ''
          // Drop server-side keepalive placeholders that came in as 'thinking'
          // before the dedicated hb_signal event existed. These are not real
          // model thinking and would otherwise pollute the TUI activity card.
          const isKeepalivePlaceholder =
            typeof thinking === 'string' &&
            /^still\s+working[\.\u2026]*\s*$/i.test(thinking.trim())
          if (isKeepalivePlaceholder) break
          if (thinking) {
            markActivity()
            thinkingRef.current = thinking
            processStoreEvent({
              type: 'thinking',
              text: thinking,
              runId: activeRunIdRef.current ?? undefined,
              sessionKey: activeSessionKeyRef.current,
              transport: 'send-stream',
            })
            onThinking?.(thinking)
          }
          break
        }
        case 'tool': {
          markActivity()
          {
            const toolName =
              typeof payload.name === 'string' ? payload.name : 'tool'
            const phase =
              typeof payload.phase === 'string' ? payload.phase : 'calling'
            const isMemory = /memory|remember|recall|save_memory/i.test(
              toolName,
            )
            const isFileWrite = /^(write_file|write|edit|Edit|Write)$/i.test(
              toolName,
            )
            const isFileRead = /^(read_file|read|Read|search_files)$/i.test(
              toolName,
            )
            const eventType = isMemory
              ? 'memory_write'
              : isFileWrite
                ? 'file_write'
                : isFileRead
                  ? 'file_read'
                  : 'tool_call'
            pushActivity({
              type: eventType,
              time: new Date().toLocaleTimeString(),
              text: `${toolName} (${phase})`,
            })
          }
          processStoreEvent({
            type: 'tool',
            phase:
              typeof payload.phase === 'string' ? payload.phase : 'calling',
            name: typeof payload.name === 'string' ? payload.name : 'tool',
            toolCallId:
              typeof payload.toolCallId === 'string'
                ? payload.toolCallId
                : undefined,
            args: payload.args,
            preview:
              typeof payload.preview === 'string' ? payload.preview : undefined,
            result:
              typeof payload.result === 'string' ? payload.result : undefined,
            runId: activeRunIdRef.current ?? undefined,
            sessionKey: activeSessionKeyRef.current,
            transport: 'send-stream',
          })
          onTool?.(payload)
          break
        }
        case 'artifact': {
          markActivity()
          const title =
            typeof payload.title === 'string' && payload.title.trim()
              ? payload.title.trim()
              : 'Artifact created'
          const kind =
            typeof payload.kind === 'string' && payload.kind.trim()
              ? payload.kind.trim()
              : 'artifact'
          const path =
            typeof payload.path === 'string' && payload.path.trim()
              ? payload.path.trim()
              : ''
          pushActivity({
            type: 'artifact',
            time: new Date().toLocaleTimeString(),
            text: path ? `${title} — ${path}` : title,
          })
          processStoreEvent({
            type: 'tool',
            phase: 'complete',
            name: `artifact:${kind}`,
            result: path ? `${title} — ${path}` : title,
            preview:
              typeof payload.preview === 'string' && payload.preview.trim()
                ? payload.preview.trim()
                : undefined,
            // Preserve the structured artifact metadata so the chat renderer
            // can show a first-class artifact card instead of degrading the
            // event to a generic tool row. See #295.
            args: {
              title,
              kind,
              path: path || undefined,
            },
            runId: activeRunIdRef.current ?? undefined,
            sessionKey: activeSessionKeyRef.current,
            transport: 'send-stream',
          })
          break
        }
        case 'step': {
          const nextUsage: StepUsagePayload = {
            inputTokens:
              typeof payload.inputTokens === 'number'
                ? payload.inputTokens
                : stepUsageRef.current.inputTokens,
            outputTokens:
              typeof payload.outputTokens === 'number'
                ? payload.outputTokens
                : stepUsageRef.current.outputTokens,
            cacheRead:
              typeof payload.cacheRead === 'number'
                ? payload.cacheRead
                : stepUsageRef.current.cacheRead,
            cacheWrite:
              typeof payload.cacheWrite === 'number'
                ? payload.cacheWrite
                : stepUsageRef.current.cacheWrite,
            contextPercent:
              typeof payload.contextPercent === 'number'
                ? payload.contextPercent
                : stepUsageRef.current.contextPercent,
            model:
              typeof payload.model === 'string'
                ? payload.model
                : stepUsageRef.current.model,
          }
          stepUsageRef.current = nextUsage
          break
        }
        case 'done': {
          const doneState = (payload as { state?: string }).state
          const errorMessage = (payload as { errorMessage?: string })
            .errorMessage
          pushActivity({
            type: 'assistant_complete',
            time: new Date().toLocaleTimeString(),
            text: doneState === 'error' ? `Error: ${errorMessage}` : 'Complete',
          })
          processStoreEvent({
            type: 'done',
            state: doneState ?? 'final',
            errorMessage,
            message: payload.message as Record<string, unknown> | undefined,
            runId: activeRunIdRef.current ?? undefined,
            sessionKey: activeSessionKeyRef.current,
            transport: 'send-stream',
          })
          if (doneState === 'error' && errorMessage) {
            markFailed(errorMessage)
            break
          }
          finishStream(payload)
          break
        }
        case 'complete': {
          finishStream(payload)
          break
        }
        case 'error': {
          // Ignore late error events after stream already completed or finished
          if (
            finishedRef.current ||
            lifecyclePhaseRef.current === 'complete' ||
            lifecyclePhaseRef.current === 'idle' ||
            lifecyclePhaseRef.current === 'error'
          ) {
            break
          }
          const errorMessage =
            (payload as { message?: string }).message ?? 'Stream error'
          markFailed(errorMessage)
          break
        }
        case 'timeout': {
          if (
            lifecyclePhaseRef.current === 'accepted' ||
            lifecyclePhaseRef.current === 'active' ||
            lifecyclePhaseRef.current === 'handoff'
          ) {
            transitionToHandoff()
          } else {
            markFailed('Request timed out')
          }
          break
        }
        case 'heartbeat': {
          markActivity()
          const activity =
            (payload as { activity?: string | null }).activity ?? null
          useChatStore.getState().setHeartbeatActivity(activity)
          break
        }
        case 'close': {
          if (fullTextRef.current) {
            finishStream()
          } else if (
            lifecyclePhaseRef.current === 'accepted' ||
            lifecyclePhaseRef.current === 'active' ||
            lifecyclePhaseRef.current === 'handoff'
          ) {
            transitionToHandoff()
          } else {
            markFailed('Hermes Agent connection closed')
          }
          break
        }
      }
    },
    [
      finishStream,
      markFailed,
      onStarted,
      onSessionResolved,
      onThinking,
      onTool,
      markActivity,
      processStoreEvent,
      pushTargetText,
      registerSendStreamRun,
      transitionToHandoff,
    ],
  )

  const startStreaming = useCallback(
    async (params: {
      sessionKey: string
      friendlyId: string
      message: string
      history?: Array<PortableHistoryMessage>
      thinking?: string
      fastMode?: boolean
      attachments?: Array<ChatAttachment>
      idempotencyKey?: string
      model?: string
      profileName?: string
    }) => {
      if (eventSourceRef.current) {
        // Preserve in-progress response as a partial message before aborting
        // so it doesn't vanish from the UI when the user interrupts
        if (fullTextRef.current && !finishedRef.current) {
          processStoreEvent({
            type: 'done',
            state: 'interrupted',
            sessionKey: activeSessionKeyRef.current,
            transport: 'send-stream',
            message: {
              role: 'assistant',
              content: [
                ...(thinkingRef.current
                  ? [
                      {
                        type: 'thinking' as const,
                        thinking: thinkingRef.current,
                      },
                    ]
                  : []),
                { type: 'text' as const, text: fullTextRef.current },
              ],
              __streamingStatus: 'interrupted',
            } as any,
          })
        }
        eventSourceRef.current.abort()
      }

      const abortController = new AbortController()
      eventSourceRef.current = abortController
      finishedRef.current = false
      resetActiveStreamState(params.sessionKey)
      lifecyclePhaseRef.current = 'requesting'
      requestedSessionKeyRef.current = params.sessionKey

      // Bump the generation token so any chunks the previous stream had
      // already buffered but not yet dispatched (after our abort() call)
      // get rejected when they reach processEvent. The local capture is
      // what this run will compare against. See #297.
      streamGenerationRef.current += 1
      const myGeneration = streamGenerationRef.current
      const clientSubmitId = params.idempotencyKey ?? crypto.randomUUID()

      setState({
        isStreaming: true,
        streamingMessageId: null,
        streamingText: '',
        streamingRunId: null,
        error: null,
      })
      useChatStore.getState().setHeartbeatActivity(null)
      // No local assistant:pending seed — durable host arrives with SSE runId
      // (`assistant:<runId>`). Until then Engine list uses processing pulse.

      const workspaceId =
        params.profileName?.trim() ||
        readCachedActiveProfile() ||
        'default'
      const runtime = getHermesChatRuntime(workspaceId, {
        profileName: params.profileName,
        onSseFrame: ({ agentSessionId, event, data }) => {
          if (streamGenerationRef.current !== myGeneration) return
          if (agentSessionId !== activeSessionKeyRef.current) {
            // Session promote may have remapped — still accept frames for the
            // active key after onSessionResolved migration.
            if (agentSessionId !== params.sessionKey) return
          }
          try {
            processEvent(event, data)
          } catch {
            // Ignore display-side frame errors; Engine already ingested.
          }
        },
        onSessionResolved: (payload) => {
          if (
            shouldResolveStreamSession({
              requestedSessionKey: params.sessionKey,
              currentSessionKey: activeSessionKeyRef.current,
              resolvedSessionKey: payload.sessionKey,
              pinMainSession,
            })
          ) {
            activeSessionKeyRef.current = payload.sessionKey
            onSessionResolved?.(payload)
          }
        },
      })

      try {
        runtime.ensureSessionHydrated(params.sessionKey)
        // Engine-primary list: user bubble must exist before SSE (Hermes does
        // not echo user prompts on the stream). Hard-refuse if a prior turn is
        // still open — UI queue is the only legal follow-up path.
        const ingested = runtime.ingestUserPrompt({
          agentSessionId: params.sessionKey,
          clientSubmitId,
          text: params.message,
        })
        if (!ingested) {
          eventSourceRef.current = null
          setState((prev) => ({
            ...prev,
            isStreaming: false,
            streamingMessageId: null,
            streamingText: '',
            streamingRunId: null,
            error: null,
          }))
          throw new Error(
            'Previous turn is still open — follow-up was not accepted into the transcript',
          )
        }
        runtime.setPendingSendOptions(clientSubmitId, {
          friendlyId: params.friendlyId,
          history: params.history,
          thinking: params.thinking,
          fastMode: params.fastMode,
          attachments: params.attachments,
          model: params.model,
        })
        // Register waiter before submitPrompt so fast sendInput cannot miss it.
        const sendDone = waitForHermesSendCompleted(clientSubmitId, {
          signal: abortController.signal,
        })
        const submitted = runtime.engine.submitPrompt({
          agentSessionId: params.sessionKey,
          clientSubmitId,
          content: [{ type: 'text', text: params.message }],
          displayPrompt: params.message,
        })
        if (!submitted.accepted) {
          notifyHermesSendCompleted(
            clientSubmitId,
            new Error('Hermes Engine rejected submitPrompt'),
          )
          throw new Error('Hermes Engine rejected submitPrompt')
        }

        markAccepted()
        schedulePostAcceptanceTimeout('accepted')

        // Engine accepted the prompt — clear optimistic "sending" status.
        // Hermes does not echo user messages via SSE.
        if (params.idempotencyKey && onMessageAccepted) {
          onMessageAccepted(
            activeSessionKeyRef.current,
            params.friendlyId,
            params.idempotencyKey,
          )
        }

        // Await commandPort.sendInput completion (not Engine busy flicker).
        // Busy-bit wait used to resolve early → empty fullText → false
        // "Connection lost" toast while gateway already accepted the turn.
        await sendDone

        if (streamGenerationRef.current !== myGeneration) return

        const lifecyclePhase = lifecyclePhaseRef.current as StreamLifecyclePhase
        if (!finishedRef.current && lifecyclePhase !== 'handoff') {
          // sendInput completed successfully. Empty assistant text is not a
          // transport failure (tool-only / notice / overlay-only display).
          finishStream()
        }
      } catch (err) {
        const errName =
          err && typeof err === 'object' && 'name' in err
            ? String((err as { name?: unknown }).name ?? '')
            : ''
        const errMessage = err instanceof Error ? err.message : String(err)
        // Chromium AbortSignal / fetch: name=AbortError, message=
        // "This operation was aborted". Never surface that as a send failure.
        const isAbort =
          errName === 'AbortError' ||
          /operation was aborted/i.test(errMessage) ||
          errMessage === 'aborted'
        if (isAbort) {
          eventSourceRef.current = null
          clearHandoffTimer()
          clearSendStreamRun()
          const abortedSessionKey = activeSessionKeyRef.current
          setState((prev) => ({
            ...prev,
            isStreaming: false,
          }))
          const abortedPhase = lifecyclePhaseRef.current as StreamLifecyclePhase
          if (abortedPhase === 'handoff') {
            schedulePostAcceptanceTimeout('handoff')
            return
          }
          clearStreamingSession(abortedSessionKey)
          if (abortedSessionKey) clearRememberedOpenTurn(abortedSessionKey)
          onAbort?.()
          return
        }
        markFailed(errMessage)
      }
    },
    [
      clearStreamingSession,
      finishStream,
      markAccepted,
      markFailed,
      onAbort,
      onMessageAccepted,
      onSessionResolved,
      pinMainSession,
      processEvent,
      resetActiveStreamState,
      schedulePostAcceptanceTimeout,
    ],
  )

  const cancelStreaming = useCallback(
    (options?: { userStop?: boolean; sessionKey?: string | null }) => {
      const userStop = options?.userStop === true
      const sessionKey =
        options?.sessionKey?.trim() ||
        activeSessionKeyRef.current?.trim() ||
        null
      const refSessionKey = activeSessionKeyRef.current?.trim() || null
      if (
        !userStop &&
        (lifecyclePhaseRef.current === 'accepted' ||
          lifecyclePhaseRef.current === 'active' ||
          lifecyclePhaseRef.current === 'handoff')
      ) {
        transitionToHandoff()
      }
      if (eventSourceRef.current) {
        eventSourceRef.current.abort()
        eventSourceRef.current = null
      }
      if (userStop) {
        const stopSessionKey = sessionKey || refSessionKey
        if (stopSessionKey) {
          const workspaceId = readCachedActiveProfile() || 'default'
          const runtime = getHermesChatRuntime(workspaceId)
          // Engine stop → commandPort.cancelTurn → /api/runs/:id/stop + settle.
          // Never tmux C-c; never bypass Engine for gateway abort.
          runtime.engine.stopSession({ agentSessionId: stopSessionKey })
        }
        const waitingRunId = sessionKey
          ? (useChatStore.getState().waitingSessionMeta[sessionKey]?.runId ??
            null)
          : null
        const stopRunId = activeRunIdRef.current || waitingRunId
        if (stopRunId) {
          unregisterSendStreamRun(stopRunId)
        }
        // Remount resets activeSessionKeyRef to "main" while Zustand may still
        // hold streamingState under the real session UUID — clear both keys or
        // Stop leaves the composer stuck busy with a dead red button.
        const store = useChatStore.getState()
        const keysToClear = new Set<string>()
        if (sessionKey) keysToClear.add(sessionKey)
        if (refSessionKey) keysToClear.add(refSessionKey)
        for (const key of keysToClear) {
          store.clearSessionWaiting(key)
          store.clearStreamingSession(key)
          clearRememberedOpenTurn(key)
        }
        activeRunIdRef.current = null
      }
      finishedRef.current = userStop || lifecyclePhaseRef.current !== 'handoff'
      if (userStop || lifecyclePhaseRef.current !== 'handoff') {
        resetActiveStreamState()
      }
    },
    [resetActiveStreamState, transitionToHandoff, unregisterSendStreamRun],
  )

  const handoffActiveStreamForProfileSwitch = useCallback(async () => {
    const phase = lifecyclePhaseRef.current
    if (
      finishedRef.current ||
      phase === 'idle' ||
      phase === 'complete' ||
      phase === 'error'
    ) {
      return false
    }
    if (phase === 'handoff' && !eventSourceRef.current) {
      return false
    }

    const runId = activeRunIdRef.current
    const sessionKey = activeSessionKeyRef.current
    const profileName = readCachedActiveProfile() ?? 'default'

    if (runId && sessionKey) {
      try {
        await fetch('/api/runs/detach', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ runId, sessionKey, profileName }),
        })
      } catch {
        // Best-effort — server may still abort if detach did not land in time.
      }
    }

    transitionToHandoff()
    if (eventSourceRef.current) {
      eventSourceRef.current.abort()
      eventSourceRef.current = null
    }
    finishedRef.current = false
    if (sessionKey) {
      useChatStore.getState().setSessionWaiting(sessionKey, runId)
    }
    return true
  }, [transitionToHandoff])

  const resetStreaming = useCallback(() => {
    cancelStreaming()
    setState({
      isStreaming: false,
      streamingMessageId: null,
      streamingText: '',
      streamingRunId: null,
      error: null,
    })
  }, [cancelStreaming])

  return {
    ...state,
    startStreaming,
    cancelStreaming,
    handoffActiveStreamForProfileSwitch,
    resetStreaming,
  }
}
