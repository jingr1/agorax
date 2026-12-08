import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentActivityDurableMessage } from '@agorax/agent-activity-core'
import {
  collectHermesUserMessageIds,
  ensureHermesDaemonBackfill,
  filterMissingHermesActivity,
  hermesDaemonNeedsBackfill,
  resetHermesDaemonBackfillFlightsForTests,
} from './hermes-daemon-backfill'

const persistActivityMock = vi.fn()
const getMessagesForProfileMock = vi.fn()
const getSessionMessageWatermarkMock = vi.fn()

vi.mock('./hermes-daemon-bridge', async () => {
  const actual = await vi.importActual<typeof import('./hermes-daemon-bridge')>(
    './hermes-daemon-bridge',
  )
  return {
    ...actual,
    persistHermesActivityToDaemon: (...args: unknown[]) =>
      persistActivityMock(...args),
  }
})

vi.mock('./profiles-browser', () => ({
  getMessagesForProfile: (...args: unknown[]) =>
    getMessagesForProfileMock(...args),
  getSessionMessageWatermarkForProfile: (...args: unknown[]) =>
    getSessionMessageWatermarkMock(...args),
  listProfilesLight: () => [{ name: 'default' }, { name: 'architect' }],
}))

function durable(
  partial: Partial<AgentActivityDurableMessage> & {
    messageId: string
    role: string
  },
): AgentActivityDurableMessage {
  return {
    workspaceId: 'hermes:architect',
    agentSessionId: 'sess-1',
    version: 1,
    sequence: 1,
    turnId: partial.turnId ?? `turn-${partial.messageId}`,
    kind: partial.kind ?? 'text',
    status: partial.status ?? 'completed',
    payload: partial.payload ?? { text: 'x' },
    occurredAtUnixMs: partial.occurredAtUnixMs ?? 1,
    ...partial,
  }
}

describe('hermes daemon backfill', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    persistActivityMock.mockReset()
    getMessagesForProfileMock.mockReset()
    getSessionMessageWatermarkMock.mockReset()
    getSessionMessageWatermarkMock.mockReturnValue(null)
    resetHermesDaemonBackfillFlightsForTests()
  })

  it('detects missing user turns', () => {
    const daemon = [durable({ messageId: 'user:a', role: 'user' })]
    const state = [
      durable({ messageId: 'user:a', role: 'user' }),
      durable({ messageId: 'user:b', role: 'user' }),
    ]
    expect(hermesDaemonNeedsBackfill({ daemonMessages: daemon, stateActivity: state })).toBe(
      true,
    )
    expect(
      filterMissingHermesActivity({
        daemonMessages: daemon,
        stateActivity: state,
      }).map((row) => row.messageId),
    ).toEqual(['user:b'])
    expect(collectHermesUserMessageIds(state)).toEqual(new Set(['user:a', 'user:b']))
  })

  it('skips when daemon already covers state users', () => {
    const rows = [
      durable({ messageId: 'user:a', role: 'user' }),
      durable({ messageId: 'assistant:r1', role: 'assistant' }),
    ]
    expect(
      hermesDaemonNeedsBackfill({ daemonMessages: rows, stateActivity: rows }),
    ).toBe(false)
  })

  it('imports empty daemon from state.db rows', async () => {
    vi.stubEnv('AGORAX_MANAGED_AGENT_URL', 'http://127.0.0.1:8788')
    getMessagesForProfileMock.mockReturnValue([
      {
        id: '1',
        session_id: 'sess-1',
        role: 'user',
        content: '你好',
        timestamp: 1_700_000_000,
        platform_message_id: 'submit-1',
      },
      {
        id: '2',
        session_id: 'sess-1',
        role: 'assistant',
        content: '收到',
        timestamp: 1_700_000_001,
      },
    ])
    persistActivityMock.mockResolvedValue({
      ok: true,
      latestVersion: 3,
    })

    const result = await ensureHermesDaemonBackfill({
      gatewaySessionId: 'sess-1',
      profileName: 'architect',
      daemonMessages: [],
    })

    expect(result).toMatchObject({
      attempted: true,
      wrote: expect.any(Number),
      reason: 'wrote',
    })
    expect(result.wrote).toBeGreaterThan(0)
    expect(persistActivityMock).toHaveBeenCalled()
    const first = persistActivityMock.mock.calls[0]![0] as {
      agentSessionId: string
      profileName: string
      messages: Array<{ messageId: string }>
    }
    expect(first.agentSessionId).toBe('sess-1')
    expect(first.profileName).toBe('architect')
    expect(first.messages.some((m) => m.messageId === 'user:submit-1')).toBe(
      true,
    )
  })

  it('only posts missing ids when daemon is partial', async () => {
    vi.stubEnv('AGORAX_MANAGED_AGENT_URL', 'http://127.0.0.1:8788')
    getMessagesForProfileMock.mockReturnValue([
      {
        id: '1',
        session_id: 'sess-1',
        role: 'user',
        content: 'one',
        timestamp: 1_700_000_000,
        platform_message_id: 'a',
      },
      {
        id: '2',
        session_id: 'sess-1',
        role: 'assistant',
        content: 'reply-a',
        timestamp: 1_700_000_001,
      },
      {
        id: '3',
        session_id: 'sess-1',
        role: 'user',
        content: 'two',
        timestamp: 1_700_000_002,
        platform_message_id: 'b',
      },
      {
        id: '4',
        session_id: 'sess-1',
        role: 'assistant',
        content: 'reply-b',
        timestamp: 1_700_000_003,
      },
    ])
    persistActivityMock.mockResolvedValue({
      ok: true,
      latestVersion: 9,
    })

    const result = await ensureHermesDaemonBackfill({
      gatewaySessionId: 'sess-1',
      profileName: 'architect',
      daemonMessages: [
        durable({
          messageId: 'user:a',
          role: 'user',
          payload: { text: 'one', clientSubmitId: 'a' },
        }),
        durable({
          messageId: 'assistant:history:sess-1:1',
          role: 'assistant',
          payload: { text: 'reply-a' },
        }),
      ],
    })

    expect(result.reason).toBe('wrote')
    expect(persistActivityMock).toHaveBeenCalled()
    const postedIds = persistActivityMock.mock.calls.flatMap(
      (call) =>
        (call[0] as { messages: Array<{ messageId: string }> }).messages.map(
          (m) => m.messageId,
        ),
    )
    expect(postedIds).not.toContain('user:a')
    expect(postedIds).toContain('user:b')
  })

  it('no-ops when already complete', async () => {
    vi.stubEnv('AGORAX_MANAGED_AGENT_URL', 'http://127.0.0.1:8788')
    getMessagesForProfileMock.mockReturnValue([
      {
        id: '1',
        session_id: 'sess-1',
        role: 'user',
        content: 'hi',
        timestamp: 1_700_000_000,
        platform_message_id: 'a',
      },
    ])

    const result = await ensureHermesDaemonBackfill({
      gatewaySessionId: 'sess-1',
      profileName: 'architect',
      daemonMessages: [
        durable({
          messageId: 'user:a',
          role: 'user',
          payload: { text: 'hi', clientSubmitId: 'a' },
        }),
      ],
    })

    expect(result).toEqual({
      attempted: false,
      wrote: 0,
      latestVersion: 1,
      reason: 'already_complete',
    })
    expect(persistActivityMock).not.toHaveBeenCalled()
  })

  it('imports multiple turns in a single batchImport HTTP POST', async () => {
    vi.stubEnv('AGORAX_MANAGED_AGENT_URL', 'http://127.0.0.1:8788')
    getSessionMessageWatermarkMock.mockReturnValue({
      totalCount: 4,
      userCount: 2,
      maxRowId: 4,
      lastTimestampMs: 1_700_000_003_000,
    })
    getMessagesForProfileMock.mockReturnValue([
      {
        id: '1',
        session_id: 'sess-batch',
        role: 'user',
        content: 'turn 1',
        timestamp: 1_700_000_000,
        platform_message_id: 't1',
      },
      {
        id: '2',
        session_id: 'sess-batch',
        role: 'assistant',
        content: 'reply 1',
        timestamp: 1_700_000_001,
      },
      {
        id: '3',
        session_id: 'sess-batch',
        role: 'user',
        content: 'turn 2',
        timestamp: 1_700_000_002,
        platform_message_id: 't2',
      },
      {
        id: '4',
        session_id: 'sess-batch',
        role: 'assistant',
        content: 'reply 2',
        timestamp: 1_700_000_003,
      },
    ])
    persistActivityMock.mockResolvedValue({ ok: true, latestVersion: 4 })

    const res = await ensureHermesDaemonBackfill({
      gatewaySessionId: 'sess-batch',
      profileName: 'architect',
      daemonMessages: [],
    })

    expect(res).toMatchObject({ attempted: true, wrote: 4, reason: 'wrote' })
    // Critical performance invariant: N turns -> 1 single POST with batchImport: true.
    expect(persistActivityMock).toHaveBeenCalledTimes(1)
    const call = persistActivityMock.mock.calls[0]![0] as {
      batchImport?: boolean
      messages: Array<{ messageId: string }>
    }
    expect(call.batchImport).toBe(true)
    expect(call.messages).toHaveLength(4)
  })

  it('hits watermark fast path with zero full-table reads and zero POSTs on repeat reads', async () => {
    vi.stubEnv('AGORAX_MANAGED_AGENT_URL', 'http://127.0.0.1:8788')
    getSessionMessageWatermarkMock.mockReturnValue({
      totalCount: 2,
      userCount: 1,
      maxRowId: 10,
      lastTimestampMs: 1_700_000_001_000,
    })
    getMessagesForProfileMock.mockReturnValue([
      {
        id: '9',
        session_id: 'sess-fast',
        role: 'user',
        content: 'hi',
        timestamp: 1_700_000_000,
        platform_message_id: 'u1',
      },
      {
        id: '10',
        session_id: 'sess-fast',
        role: 'assistant',
        content: 'hello',
        timestamp: 1_700_000_001,
      },
    ])
    persistActivityMock.mockResolvedValue({ ok: true, latestVersion: 2 })

    // First call imports and caches watermark.
    const first = await ensureHermesDaemonBackfill({
      gatewaySessionId: 'sess-fast',
      profileName: 'architect',
      daemonMessages: [],
    })
    expect(first.reason).toBe('wrote')
    expect(getMessagesForProfileMock).toHaveBeenCalledTimes(1)
    expect(persistActivityMock).toHaveBeenCalledTimes(1)

    // Second call with unchanged watermark and synced daemon skips full read + POST.
    getMessagesForProfileMock.mockClear()
    persistActivityMock.mockClear()
    const second = await ensureHermesDaemonBackfill({
      gatewaySessionId: 'sess-fast',
      profileName: 'architect',
      daemonMessages: [
        durable({ messageId: 'user:u1', role: 'user', version: 1 }),
        durable({ messageId: 'assistant:r1', role: 'assistant', version: 2 }),
      ],
    })
    expect(second).toEqual({
      attempted: false,
      wrote: 0,
      latestVersion: 2,
      reason: 'already_complete',
    })
    expect(getMessagesForProfileMock).not.toHaveBeenCalled()
    expect(persistActivityMock).not.toHaveBeenCalled()
  })

  it('short-circuits on zero-row watermark without reading full messages', async () => {
    vi.stubEnv('AGORAX_MANAGED_AGENT_URL', 'http://127.0.0.1:8788')
    getSessionMessageWatermarkMock.mockReturnValue({
      totalCount: 0,
      userCount: 0,
      maxRowId: 0,
      lastTimestampMs: 0,
    })

    const res = await ensureHermesDaemonBackfill({
      gatewaySessionId: 'sess-empty',
      profileName: 'architect',
      daemonMessages: [],
    })
    expect(res).toEqual({
      attempted: false,
      wrote: 0,
      latestVersion: 0,
      reason: 'no_state_rows',
    })
    expect(getMessagesForProfileMock).not.toHaveBeenCalled()
    expect(persistActivityMock).not.toHaveBeenCalled()
  })

  it('truncates fractional occurredAtUnixMs for daemon int64', async () => {
    vi.stubEnv('AGORAX_MANAGED_AGENT_URL', 'http://127.0.0.1:8788')
    getMessagesForProfileMock.mockReturnValue([
      {
        id: '1',
        session_id: 'sess-1',
        role: 'user',
        content: 'hi',
        // Fractional unix seconds → toChatMessage *1000 leaves a float ms.
        timestamp: 1_700_000_000.3765,
        platform_message_id: 'a',
      },
    ])
    persistActivityMock.mockResolvedValue({ ok: true, latestVersion: 1 })

    await ensureHermesDaemonBackfill({
      gatewaySessionId: 'sess-1',
      profileName: 'architect',
      daemonMessages: [],
    })

    const first = persistActivityMock.mock.calls[0]![0] as {
      messages: Array<{ occurredAtUnixMs: number }>
    }
    expect(Number.isInteger(first.messages[0]!.occurredAtUnixMs)).toBe(true)
  })

  it('swallows bridge failures without throwing', async () => {
    vi.stubEnv('AGORAX_MANAGED_AGENT_URL', 'http://127.0.0.1:8788')
    getMessagesForProfileMock.mockReturnValue([
      {
        id: '1',
        session_id: 'sess-1',
        role: 'user',
        content: 'hi',
        timestamp: 1_700_000_000,
        platform_message_id: 'a',
      },
    ])
    persistActivityMock.mockRejectedValue(new Error('bridge down'))

    await expect(
      ensureHermesDaemonBackfill({
        gatewaySessionId: 'sess-1',
        profileName: 'architect',
        daemonMessages: [],
      }),
    ).resolves.toEqual({
      attempted: true,
      wrote: 0,
      latestVersion: 0,
      reason: 'failed',
    })
  })
})
