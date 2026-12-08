import { beforeEach, describe, expect, it } from 'vitest'
import { selectSessionMessages } from '@agorax/agent-activity-core'
import {
  createHermesAgentEngine,
  createHermesCommandPort,
  createHermesSessionSkeleton,
  hydrateHermesAgentEngine,
  selectHermesChatState,
} from './hermes-agent-engine'
import {
  __resetRememberedOpenTurnForTests,
  clearRememberedOpenTurnBySubmitId,
  getRememberedOpenTurn,
  ingestEngineUserPromptMessage,
  rememberOpenTurn,
  REMEMBERED_OPEN_TURN_ORPHAN_GRACE_MS,
  shouldClearRememberedOpenTurn,
} from './engine-user-prompt-ingest'
import { projectChatToTranscriptRows } from './agent-transcript-vm'
import { createTestActivityCoordinator } from './test-activity-coordinator'

describe('ingestEngineUserPromptMessage', () => {
  it('seeds optimistic user into overlay only; Engine bucket stays empty', () => {
    const workspaceId = 'ws'
    const commandPort = createHermesCommandPort({
      workspaceId,
      getMapping: async () => null,
      putMapping: async (m) => m,
      onActivityEvent: () => undefined,
    })
    const engine = createHermesAgentEngine({ workspaceId, commandPort })
    const { coordinator, project } = createTestActivityCoordinator({
      engine,
      workspaceId,
    })
    hydrateHermesAgentEngine(
      engine,
      createHermesSessionSkeleton({
        workspaceId,
        agentSessionId: 'sess-1',
      }),
    )
    expect(
      ingestEngineUserPromptMessage({
        engine,
        seedOptimisticMessage: (message) =>
          coordinator.seedOptimisticMessage(message),
        workspaceId,
        agentSessionId: 'sess-1',
        clientSubmitId: 'c-continue',
        text: '继续',
        occurredAtUnixMs: 1_700_000_000_000,
      }),
    ).toBe(true)

    // Tutti contract: durable Engine bucket has no optimistic user.
    expect(selectSessionMessages(engine.getSnapshot(), 'sess-1')).toEqual([])
    expect(getRememberedOpenTurn('sess-1')).toMatchObject({
      clientSubmitId: 'c-continue',
      turnId: 'turn-c-continue',
    })

    const sessionMessages = coordinator.project(
      project(engine.getSnapshot()),
    ).sessionMessagesById['sess-1']
    const chat = selectHermesChatState(engine.getSnapshot(), 'sess-1', {
      sessionMessages,
      isSubmitting: true,
    })
    expect(chat.turnBusy).toBe(true)
    expect(chat.streamingMessageId).toBeNull()
    expect(
      projectChatToTranscriptRows(chat.messages, {
        turnBusy: true,
        openTurnKey: 'c-continue',
      }).map((r) => r.key),
    ).toEqual(['user:c-continue', 'processing:c-continue'])
    coordinator.dispose()
    engine.dispose()
  })
})

describe('shouldClearRememberedOpenTurn', () => {
  beforeEach(() => {
    __resetRememberedOpenTurnForTests()
  })

  it('clears when latestTurn settled matches remembered turnId even if active is still settled', () => {
    // Bug: Hermes required !active; settled-but-non-null active left the
    // composer gate open so queued follow-ups never entered Engine.
    const remembered = {
      clientSubmitId: 'c1',
      turnId: 'turn-c1',
      rememberedAtUnixMs: 1_000,
    }
    expect(
      shouldClearRememberedOpenTurn({
        remembered,
        activeTurn: { turnId: 'turn-c1', phase: 'settled' },
        latestTurn: { turnId: 'turn-c1', phase: 'settled' },
        nowUnixMs: 1_100,
      }),
    ).toBe(true)
  })

  it('does not clear during ingest→activeTurn gap while a prior settled turn sits on latestTurn', () => {
    const remembered = {
      clientSubmitId: 'c2',
      turnId: 'turn-c2',
      rememberedAtUnixMs: 1_000,
    }
    expect(
      shouldClearRememberedOpenTurn({
        remembered,
        activeTurn: null,
        latestTurn: { turnId: 'turn-prior', phase: 'settled' },
        nowUnixMs: 1_000 + 5_000,
      }),
    ).toBe(false)
  })

  it('clears orphan nonce after grace when Engine has no running turn', () => {
    const remembered = {
      clientSubmitId: 'c3',
      turnId: 'turn-c3',
      rememberedAtUnixMs: 1_000,
    }
    expect(
      shouldClearRememberedOpenTurn({
        remembered,
        activeTurn: null,
        latestTurn: { turnId: 'turn-other', phase: 'settled' },
        nowUnixMs: 1_000 + REMEMBERED_OPEN_TURN_ORPHAN_GRACE_MS,
      }),
    ).toBe(true)
  })

  it('keeps gate closed while activeTurn is still running', () => {
    const remembered = {
      clientSubmitId: 'c4',
      turnId: 'turn-c4',
      rememberedAtUnixMs: 1_000,
    }
    expect(
      shouldClearRememberedOpenTurn({
        remembered,
        activeTurn: { turnId: 'turn-c4', phase: 'running' },
        latestTurn: { turnId: 'turn-c4', phase: 'running' },
        nowUnixMs: 1_000 + REMEMBERED_OPEN_TURN_ORPHAN_GRACE_MS + 1,
      }),
    ).toBe(false)
  })
})

describe('clearRememberedOpenTurnBySubmitId', () => {
  beforeEach(() => {
    __resetRememberedOpenTurnForTests()
  })

  it('drops the nonce so a queued follow-up can ingest', () => {
    rememberOpenTurn({
      agentSessionId: 'sess-q',
      clientSubmitId: 'prior',
      turnId: 'turn-prior',
      nowUnixMs: 1,
    })
    expect(getRememberedOpenTurn('sess-q')?.clientSubmitId).toBe('prior')
    clearRememberedOpenTurnBySubmitId('prior')
    expect(getRememberedOpenTurn('sess-q')).toBeNull()
  })
})
