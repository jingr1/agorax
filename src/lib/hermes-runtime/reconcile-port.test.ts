import { describe, expect, it, vi } from 'vitest'
import {
  createHermesSessionReconcilePort,
  HERMES_RECONCILE_DEFAULT_PAGE_LIMIT,
} from './reconcile-port'

describe('createHermesSessionReconcilePort', () => {
  it('normalizes daemon hermes:<profile> workspaceId to engine workspaceId on detail and messages', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/detail')) {
        return new Response(
          JSON.stringify({
            detail: {
              workspaceId: 'hermes:architect',
              session: {
                agentSessionId: 'sess-1',
                workspaceId: 'hermes:architect',
                messageVersion: 2,
              },
              turns: [],
              childSessions: [
                {
                  agentSessionId: 'child-1',
                  workspaceId: 'hermes:architect',
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      expect(url).toContain(`limit=${HERMES_RECONCILE_DEFAULT_PAGE_LIMIT}`)
      return new Response(
        JSON.stringify({
          messages: [
            {
              agentSessionId: 'sess-1',
              workspaceId: 'hermes:architect',
              messageId: 'user:1',
              version: 1,
            },
            {
              agentSessionId: 'sess-1',
              workspaceId: 'hermes:architect',
              messageId: 'assistant:1',
              version: 2,
            },
          ],
          latestVersion: 2,
          hasMore: false,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }) as unknown as typeof fetch

    const port = createHermesSessionReconcilePort({
      profileName: 'architect',
      fetchImpl,
    })

    const detail = await port.getSessionDetail({
      agentSessionId: 'sess-1',
      projection: 'authoritative',
      workspaceId: 'architect',
    })
    expect(detail.workspaceId).toBe('architect')
    expect(detail.session.workspaceId).toBe('architect')
    expect(detail.childSessions[0]?.workspaceId).toBe('architect')

    const page = await port.listSessionMessages({
      agentSessionId: 'sess-1',
      order: 'desc',
      limit: 500,
      workspaceId: 'architect',
    })
    expect(page.messages).toHaveLength(2)
    expect(page.messages.every((m) => m.workspaceId === 'architect')).toBe(true)
    expect(page.hasMore).toBe(false)
  })
})
