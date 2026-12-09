import { describe, expect, it } from 'vitest'

import {
  collectGatewayPayloadToolEvents,
  collectSyntheticLiveThinkingText,
  collectSyntheticLiveToolEvents,
  createSyntheticLiveToolTracker,
  isSyntheticFallbackToolCallId,
  upsertLiveToolEntry,
  type LiveToolRecord,
} from './-send-stream-live-tools'
import { buildSessionMessagesPath } from '../../server/hermes-api'
import {
  consumeInlineThinking,
  extractReasoningFromGatewayEvent,
  extractReasoningFromToolProgress,
  extractStreamingThinking,
  takeAssistantCompletedContent,
} from './send-stream'

describe('extractReasoningFromToolProgress', () => {
  it('extracts reasoning from event_type reasoning.available preview', () => {
    expect(
      extractReasoningFromToolProgress({
        event: 'reasoning.available',
        preview: 'I should check the config first',
      }),
    ).toBe('I should check the config first')
  })

  it('extracts reasoning from string tool _thinking name', () => {
    expect(
      extractReasoningFromToolProgress({
        tool: '_thinking',
        name: 'reading the plan',
      }),
    ).toBe('reading the plan')
  })

  it('extracts reasoning from tool object name _thinking', () => {
    expect(
      extractReasoningFromToolProgress({
        tool: { name: '_thinking' },
        delta: 'incremental token',
      }),
    ).toBe('incremental token')
  })

  it('returns null for a regular tool progress', () => {
    expect(
      extractReasoningFromToolProgress({
        tool: 'read_file',
        delta: '{"path":"/tmp/a"}',
      }),
    ).toBeNull()
  })
})

describe('extractReasoningFromGatewayEvent', () => {
  it('extracts reasoning.delta text for Activity thinking', () => {
    expect(
      extractReasoningFromGatewayEvent('reasoning.delta', {
        delta: 'First I will inspect the repo.',
      }),
    ).toBe('First I will inspect the repo.')
  })

  it('extracts response.reasoning_text.delta nested content', () => {
    expect(
      extractReasoningFromGatewayEvent('response.reasoning_text.delta', {
        delta: { text: 'nested reasoning' },
      }),
    ).toBe('nested reasoning')
  })

  it('returns null for unrelated events', () => {
    expect(
      extractReasoningFromGatewayEvent('tool.completed', {
        delta: 'not reasoning',
      }),
    ).toBeNull()
  })
})

describe('collectSyntheticLiveThinkingText', () => {
  it('extracts reasoning blocks from assistant session messages', () => {
    expect(
      collectSyntheticLiveThinkingText([
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'Inspect the redeploy sample first.' },
          ],
        },
      ]),
    ).toBe('Inspect the redeploy sample first.')
  })

  it('prefers the longest reasoning trace across assistant rows', () => {
    expect(
      collectSyntheticLiveThinkingText([
        {
          role: 'assistant',
          content: [{ type: 'thinking', thinking: 'short' }],
        },
        {
          role: 'assistant',
          reasoning_content: 'longer reasoning trace from gateway persistence',
        },
      ]),
    ).toBe('longer reasoning trace from gateway persistence')
  })
})

describe('extractStreamingThinking', () => {
  it('emits the unclosed body and keeps the tag for the next chunk', () => {
    const open = extractStreamingThinking('before <thinking>still planning')
    expect(open.displayText).toBe('before ')
    expect(open.pendingThinking).toBe('still planning')
    expect(open.extractedThinking).toBe('')
    expect(open.remainingBuffer).toBe('before <thinking>still planning')

    const closed = extractStreamingThinking(
      `${open.remainingBuffer}</thinking> after`,
    )
    expect(closed.extractedThinking).toBe('still planning')
    expect(closed.pendingThinking).toBe('')
    expect(closed.displayText).toBe('before  after')
    expect(closed.remainingBuffer).toBe('before  after')
  })

  it('holds a tag whose closing bracket has not arrived', () => {
    const split = extractStreamingThinking('hello <thinking')
    expect(split.displayText).toBe('hello ')
    expect(split.pendingThinking).toBe('')
    expect(split.remainingBuffer).toBe('hello <thinking')
  })
})

describe('takeAssistantCompletedContent', () => {
  it('drops final_response when deltas already streamed it', () => {
    const streamed = 'udev 规则没生效。\n\n找到原因了。'
    expect(
      takeAssistantCompletedContent(streamed, '找到原因了。', true),
    ).toBe(streamed)
    expect(takeAssistantCompletedContent(streamed, streamed, true)).toBe(
      streamed,
    )
  })

  it('uses final_response when the turn produced no deltas', () => {
    expect(takeAssistantCompletedContent('', 'final reply', false)).toBe(
      'final reply',
    )
  })
})

describe('consumeInlineThinking', () => {
  it('does not commit the open body twice when the tag closes', () => {
    const open = consumeInlineThinking('<thinking>plan', '')
    expect(open.liveThinking).toBe('plan')
    expect(open.closedThinking).toBe('')

    const closed = consumeInlineThinking(`${open.buffer}</thinking>`, open.closedThinking)
    expect(closed.closedThinking).toBe('plan')
    expect(closed.liveThinking).toBe('plan')
  })
})

describe('collectGatewayPayloadToolEvents', () => {
  it('emits calling from tool_calls already on the event', () => {
    const tracker = createSyntheticLiveToolTracker()
    const events = collectGatewayPayloadToolEvents({
      data: {
        tool_calls: [
          {
            id: 'toolu_1',
            function: {
              name: 'read_file',
              arguments: '{"path":"/tmp/AGENTS.md"}',
            },
          },
        ],
      },
      tracker,
      sessionKey: 'session-1',
      runId: 'run-1',
    })
    expect(events).toEqual([
      {
        phase: 'calling',
        name: 'read_file',
        toolCallId: 'toolu_1',
        args: { path: '/tmp/AGENTS.md' },
        result: undefined,
        sessionKey: 'session-1',
        runId: 'run-1',
      },
    ])
  })
})

describe('collectSyntheticLiveToolEvents', () => {
  it('emits a live calling event as soon as an assistant tool call appears, before any tool result exists', () => {
    const tracker = createSyntheticLiveToolTracker()

    const events = collectSyntheticLiveToolEvents({
      messages: [
        {
          role: 'assistant',
          tool_calls: [
            {
              id: 'toolu_1',
              function: {
                name: 'read_file',
                arguments: '{"path":"/tmp/AGENTS.md"}',
              },
            },
          ],
        },
      ],
      tracker,
      sessionKey: 'session-1',
      runId: 'run-1',
    })

    expect(events).toEqual([
      {
        phase: 'calling',
        name: 'read_file',
        toolCallId: 'toolu_1',
        args: { path: '/tmp/AGENTS.md' },
        result: undefined,
        sessionKey: 'session-1',
        runId: 'run-1',
      },
    ])
  })

  it('emits calling before complete when the tool result is already persisted', () => {
    const tracker = createSyntheticLiveToolTracker()

    const events = collectSyntheticLiveToolEvents({
      messages: [
        {
          role: 'assistant',
          tool_calls: [
            {
              id: 'toolu_1',
              function: {
                name: 'read_file',
                arguments: '{"path":"/tmp/AGENTS.md"}',
              },
            },
          ],
        },
        {
          role: 'tool',
          tool_call_id: 'toolu_1',
          content: [{ type: 'text', text: 'file contents here' }],
        },
      ],
      tracker,
      sessionKey: 'session-1',
      runId: 'run-1',
    })

    expect(events).toEqual([
      {
        phase: 'calling',
        name: 'read_file',
        toolCallId: 'toolu_1',
        args: { path: '/tmp/AGENTS.md' },
        result: undefined,
        sessionKey: 'session-1',
        runId: 'run-1',
      },
      {
        phase: 'complete',
        name: 'read_file',
        toolCallId: 'toolu_1',
        args: { path: '/tmp/AGENTS.md' },
        result: 'file contents here',
        sessionKey: 'session-1',
        runId: 'run-1',
      },
    ])
  })

  it('upgrades the same live tool card to complete when the matching tool result lands', () => {
    const tracker = createSyntheticLiveToolTracker()

    collectSyntheticLiveToolEvents({
      messages: [
        {
          role: 'assistant',
          tool_calls: [
            {
              id: 'toolu_1',
              function: {
                name: 'read_file',
                arguments: '{"path":"/tmp/AGENTS.md"}',
              },
            },
          ],
        },
      ],
      tracker,
      sessionKey: 'session-1',
      runId: 'run-1',
    })

    const events = collectSyntheticLiveToolEvents({
      messages: [
        {
          role: 'assistant',
          tool_calls: [
            {
              id: 'toolu_1',
              function: {
                name: 'read_file',
                arguments: '{"path":"/tmp/AGENTS.md"}',
              },
            },
          ],
        },
        {
          role: 'tool',
          tool_call_id: 'toolu_1',
          content: [{ type: 'text', text: 'file contents here' }],
        },
      ],
      tracker,
      sessionKey: 'session-1',
      runId: 'run-1',
    })

    expect(events).toEqual([
      {
        phase: 'complete',
        name: 'read_file',
        toolCallId: 'toolu_1',
        args: { path: '/tmp/AGENTS.md' },
        result: 'file contents here',
        sessionKey: 'session-1',
        runId: 'run-1',
      },
    ])
  })
})

describe('upsertLiveToolEntry deduplication', () => {
  it('replaces synthetic runId:toolName placeholder when real tool_call_id arrives', () => {
    const liveToolsById = new Map<string, LiveToolRecord>()
    const runId = 'run_83355d94a44d'

    // Live gateway SSE omits tool_call_id -> synthetic fallback id.
    upsertLiveToolEntry(
      liveToolsById,
      {
        toolCallId: `${runId}:read_file`,
        name: 'read_file',
        phase: 'calling',
        args: { path: 'a.py' },
      },
      runId,
    )
    expect(Array.from(liveToolsById.keys())).toEqual([`${runId}:read_file`])

    // Poller/backfill discovers the real persisted tool_call.id.
    upsertLiveToolEntry(
      liveToolsById,
      {
        toolCallId: 'read_file_126_fc36ae43',
        name: 'read_file',
        phase: 'complete',
        result: 'ok',
      },
      runId,
    )

    expect(Array.from(liveToolsById.keys())).toEqual(['read_file_126_fc36ae43'])
    expect(liveToolsById.get('read_file_126_fc36ae43')).toEqual({
      id: 'read_file_126_fc36ae43',
      name: 'read_file',
      phase: 'complete',
      args: { path: 'a.py' },
      result: 'ok',
    })
  })

  it('does not resurrect a synthetic placeholder on late live tool.completed after real id exists', () => {
    const liveToolsById = new Map<string, LiveToolRecord>()
    const runId = 'run_abc123'

    upsertLiveToolEntry(
      liveToolsById,
      {
        toolCallId: 'terminal_1_aa',
        name: 'terminal',
        phase: 'calling',
        args: { command: 'pytest' },
      },
      runId,
    )

    // Late live SSE completion with synthetic fallback id enriches real record instead of duplicating.
    upsertLiveToolEntry(
      liveToolsById,
      {
        toolCallId: `${runId}:terminal`,
        name: 'terminal',
        phase: 'complete',
        result: '5 passed',
      },
      runId,
    )

    expect(liveToolsById.size).toBe(1)
    expect(liveToolsById.get('terminal_1_aa')).toEqual({
      id: 'terminal_1_aa',
      name: 'terminal',
      phase: 'complete',
      args: { command: 'pytest' },
      result: '5 passed',
    })
  })

  it('keeps multiple real calls of the same tool without leaking synthetic placeholders', () => {
    const liveToolsById = new Map<string, LiveToolRecord>()
    const runId = 'run_multi'

    upsertLiveToolEntry(
      liveToolsById,
      { toolCallId: `${runId}:read_file`, name: 'read_file', phase: 'calling' },
      runId,
    )
    upsertLiveToolEntry(
      liveToolsById,
      { toolCallId: 'read_file_1', name: 'read_file', phase: 'complete', result: 'r1' },
      runId,
    )
    upsertLiveToolEntry(
      liveToolsById,
      { toolCallId: `${runId}:read_file`, name: 'read_file', phase: 'calling' },
      runId,
    )
    upsertLiveToolEntry(
      liveToolsById,
      { toolCallId: 'read_file_2', name: 'read_file', phase: 'complete', result: 'r2' },
      runId,
    )

    expect(Array.from(liveToolsById.keys())).toEqual(['read_file_1', 'read_file_2'])
  })

  it('retains live-only synthetic tool calls when no persisted id arrives', () => {
    const liveToolsById = new Map<string, LiveToolRecord>()
    const runId = 'run_liveonly'

    upsertLiveToolEntry(
      liveToolsById,
      { toolCallId: `${runId}:web_search`, name: 'web_search', phase: 'calling' },
      runId,
    )
    upsertLiveToolEntry(
      liveToolsById,
      {
        toolCallId: `${runId}:web_search`,
        name: 'web_search',
        phase: 'complete',
        result: 'hits',
      },
      runId,
    )

    expect(isSyntheticFallbackToolCallId(`${runId}:web_search`, 'web_search', runId)).toBe(true)
    expect(isSyntheticFallbackToolCallId('web_search_1', 'web_search', runId)).toBe(false)
    expect(liveToolsById.size).toBe(1)
    expect(liveToolsById.get(`${runId}:web_search`)?.phase).toBe('complete')
  })
})

describe('buildSessionMessagesPath', () => {
  it('omits query params when no pagination options are provided', () => {
    expect(buildSessionMessagesPath('sess-1')).toBe('/api/sessions/sess-1/messages')
  })

  it('encodes incremental offset, limit, and order options', () => {
    expect(
      buildSessionMessagesPath('sess-1', {
        order: 'oldest',
        offset: 54,
        limit: 200,
      }),
    ).toBe('/api/sessions/sess-1/messages?limit=200&offset=54&order=oldest')
  })
})
