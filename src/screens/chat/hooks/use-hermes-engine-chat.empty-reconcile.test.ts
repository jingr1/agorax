/**
 * Regression: empty Engine + requestSessionReconcile must not re-enter on
 * every snapshot (Maximum update depth when mapped Hermes history is empty).
 */
import { describe, expect, it } from 'vitest'
import {
  shouldReconcileOnHermesEventsReconnect,
  shouldReconcileOnHermesTurnArchived,
  shouldRequestCachedSessionReturnReconcile,
  shouldRequestEmptySessionReconcile,
} from './use-hermes-engine-chat'

describe('shouldRequestEmptySessionReconcile', () => {
  it('requests once while live messages stay empty, then allows retry after fill', () => {
    let already: string | null = null
    const run = (sid: string, liveMessageCount: number) => {
      const gate = shouldRequestEmptySessionReconcile({
        workspaceId: 'default',
        agentSessionId: sid,
        liveMessageCount,
        alreadyRequestedFor: already,
      })
      already = gate.nextAlreadyRequestedFor
      return gate.request
    }

    expect(run('sess-1', 0)).toBe(true)
    expect(run('sess-1', 0)).toBe(false)
    expect(run('sess-1', 0)).toBe(false)

    expect(run('sess-1', 2)).toBe(false)
    expect(already).toBeNull()

    expect(run('sess-1', 0)).toBe(true)
    expect(run('sess-2', 0)).toBe(true)
    expect(run('sess-2', 0)).toBe(false)
  })

  it('re-requests after workspace profile correction with the same session id', () => {
    let already: string | null = null
    const run = (workspaceId: string, sid: string) => {
      const gate = shouldRequestEmptySessionReconcile({
        workspaceId,
        agentSessionId: sid,
        liveMessageCount: 0,
        alreadyRequestedFor: already,
      })
      already = gate.nextAlreadyRequestedFor
      return gate.request
    }

    expect(run('default', '2380d15b')).toBe(true)
    expect(run('default', '2380d15b')).toBe(false)
    expect(run('architect', '2380d15b')).toBe(true)
    expect(run('architect', '2380d15b')).toBe(false)
  })
})

describe('shouldRequestCachedSessionReturnReconcile', () => {
  it('requests once when returning to a non-empty cached session and re-requests on switch', () => {
    let last: string | null = null
    const run = (
      workspaceId: string,
      sid: string | null,
      liveMessageCount: number,
      isSubmitting = false,
    ) => {
      const gate = shouldRequestCachedSessionReturnReconcile({
        workspaceId,
        agentSessionId: sid,
        historyReady: true,
        liveMessageCount,
        isSubmitting,
        lastRequestedFor: last,
      })
      last = gate.nextLastRequestedFor
      return gate.request
    }

    // Empty session is handled by shouldRequestEmptySessionReconcile.
    expect(run('aider', 'sess-1', 0)).toBe(false)
    // Switching to another cached session triggers one incremental reconcile.
    expect(run('aider', 'sess-2', 12)).toBe(true)
    // Repeated check on same session does not loop.
    expect(run('aider', 'sess-2', 12)).toBe(false)
    // Navigating back to sess-1 (now cached with messages) triggers one reconcile.
    expect(run('aider', 'sess-1', 10)).toBe(true)
    expect(run('aider', 'sess-1', 10)).toBe(false)
    // Profile switch with same session id re-requests.
    expect(run('default', 'sess-1', 10)).toBe(true)
  })

  it('skips when actively submitting, busy, open-turn, or history is not ready', () => {
    expect(
      shouldRequestCachedSessionReturnReconcile({
        workspaceId: 'aider',
        agentSessionId: 'sess-1',
        historyReady: true,
        liveMessageCount: 5,
        isSubmitting: true,
        lastRequestedFor: null,
      }).request,
    ).toBe(false)

    expect(
      shouldRequestCachedSessionReturnReconcile({
        workspaceId: 'aider',
        agentSessionId: 'sess-1',
        historyReady: true,
        liveMessageCount: 5,
        turnBusy: true,
        lastRequestedFor: null,
      }).request,
    ).toBe(false)

    expect(
      shouldRequestCachedSessionReturnReconcile({
        workspaceId: 'aider',
        agentSessionId: 'sess-1',
        historyReady: true,
        liveMessageCount: 5,
        hasRememberedOpenTurn: true,
        lastRequestedFor: null,
      }).request,
    ).toBe(false)

    expect(
      shouldRequestCachedSessionReturnReconcile({
        workspaceId: 'aider',
        agentSessionId: 'sess-1',
        historyReady: false,
        liveMessageCount: 5,
        isSubmitting: false,
        lastRequestedFor: null,
      }).request,
    ).toBe(false)
  })
})

describe('shouldReconcileOnHermesTurnArchived', () => {
  it('reconciles detached handoff only when this tab is idle', () => {
    expect(
      shouldReconcileOnHermesTurnArchived({
        isPortableMode: false,
        activeSessionKey: 'sess-1',
        eventSessionKey: 'sess-1',
        detached: true,
        localIsStreaming: false,
        eventRunId: 'run_123',
        existingMessageIds: new Set(['user:u1']),
      }),
    ).toBe(true)

    expect(
      shouldReconcileOnHermesTurnArchived({
        isPortableMode: false,
        activeSessionKey: 'sess-1',
        eventSessionKey: 'sess-1',
        detached: true,
        localIsStreaming: true,
        eventRunId: 'run_123',
      }),
    ).toBe(false)
  })

  it('never reconciles non-detached archive on the direct SSE tab', () => {
    expect(
      shouldReconcileOnHermesTurnArchived({
        isPortableMode: false,
        activeSessionKey: 'sess-1',
        eventSessionKey: 'sess-1',
        detached: false,
        localIsStreaming: false,
        eventRunId: 'run_123',
        existingMessageIds: new Set(['user:u1']),
      }),
    ).toBe(false)

    expect(
      shouldReconcileOnHermesTurnArchived({
        isPortableMode: false,
        activeSessionKey: 'sess-1',
        eventSessionKey: 'sess-1',
        detached: false,
        localIsStreaming: false,
        eventRunId: 'run_456',
        existingMessageIds: new Set(['user:u1', 'assistant:run_456']),
      }),
    ).toBe(false)
  })

  it('ignores portable mode or unrelated sessions', () => {
    expect(
      shouldReconcileOnHermesTurnArchived({
        isPortableMode: true,
        activeSessionKey: 'sess-1',
        eventSessionKey: 'sess-1',
        detached: true,
        localIsStreaming: false,
      }),
    ).toBe(false)

    expect(
      shouldReconcileOnHermesTurnArchived({
        isPortableMode: false,
        activeSessionKey: 'sess-1',
        eventSessionKey: 'sess-other',
        detached: true,
        localIsStreaming: false,
      }),
    ).toBe(false)
  })
})

describe('shouldReconcileOnHermesEventsReconnect', () => {
  it('reconciles only when idle on a concrete Hermes session', () => {
    expect(
      shouldReconcileOnHermesEventsReconnect({
        isPortableMode: false,
        activeSessionKey: 'sess-1',
        localIsStreaming: false,
      }),
    ).toBe(true)

    expect(
      shouldReconcileOnHermesEventsReconnect({
        isPortableMode: false,
        activeSessionKey: 'sess-1',
        localIsStreaming: true,
      }),
    ).toBe(false)

    expect(
      shouldReconcileOnHermesEventsReconnect({
        isPortableMode: false,
        activeSessionKey: 'sess-1',
        localIsStreaming: false,
        turnBusy: true,
      }),
    ).toBe(false)

    expect(
      shouldReconcileOnHermesEventsReconnect({
        isPortableMode: false,
        activeSessionKey: 'sess-1',
        localIsStreaming: false,
        hasRememberedOpenTurn: true,
      }),
    ).toBe(false)

    expect(
      shouldReconcileOnHermesEventsReconnect({
        isPortableMode: true,
        activeSessionKey: 'sess-1',
        localIsStreaming: false,
      }),
    ).toBe(false)
  })
})
