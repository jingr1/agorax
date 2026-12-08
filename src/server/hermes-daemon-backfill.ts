/**
 * Lazy state.db → daemon agent.db import for mapped Hermes 1:1 sessions.
 * Gateway stays execution-only; display SoT remains daemon after import.
 */

import type { AgentActivityDurableMessage } from '@agorax/agent-activity-core'
import { hermesHistoryMessagesToActivity } from '@/lib/hermes-history-to-activity'
import type { ChatMessage } from '@/screens/chat/types'
import { toChatMessage } from './hermes-api'
import {
  hermesDaemonWorkspaceId,
  persistHermesActivityToDaemon,
  type HermesBridgeActivityMessage,
} from './hermes-daemon-bridge'
import { getMessagesForProfile } from './profiles-browser'

const inflight = new Map<string, Promise<HermesDaemonBackfillResult>>()

export type HermesDaemonBackfillResult = {
  attempted: boolean
  wrote: number
  latestVersion: number
  reason?:
    | 'daemon_unconfigured'
    | 'no_state_rows'
    | 'already_complete'
    | 'wrote'
    | 'failed'
}

function flightKey(profileName: string, gatewaySessionId: string): string {
  return `${profileName.trim() || 'default'}::${gatewaySessionId.trim()}`
}

export function collectHermesUserMessageIds(
  messages: readonly AgentActivityDurableMessage[],
): Set<string> {
  const ids = new Set<string>()
  for (const row of messages) {
    if (row.role !== 'user') continue
    const id = row.messageId?.trim()
    if (id) ids.add(id)
  }
  return ids
}

export function hermesDaemonNeedsBackfill(input: {
  daemonMessages: readonly AgentActivityDurableMessage[]
  stateActivity: readonly AgentActivityDurableMessage[]
}): boolean {
  if (input.stateActivity.length === 0) return false
  if (input.daemonMessages.length === 0) return true
  const daemonUsers = collectHermesUserMessageIds(input.daemonMessages)
  const stateUsers = collectHermesUserMessageIds(input.stateActivity)
  if (stateUsers.size === 0) {
    // No user boundaries — still import when daemon lacks any of the state ids.
    const daemonIds = new Set(
      input.daemonMessages.map((row) => row.messageId.trim()).filter(Boolean),
    )
    return input.stateActivity.some(
      (row) => row.messageId.trim() && !daemonIds.has(row.messageId.trim()),
    )
  }
  for (const id of stateUsers) {
    if (!daemonUsers.has(id)) return true
  }
  return false
}

export function filterMissingHermesActivity(input: {
  daemonMessages: readonly AgentActivityDurableMessage[]
  stateActivity: readonly AgentActivityDurableMessage[]
}): AgentActivityDurableMessage[] {
  const existing = new Set(
    input.daemonMessages.map((row) => row.messageId.trim()).filter(Boolean),
  )
  return input.stateActivity.filter((row) => {
    const id = row.messageId.trim()
    return Boolean(id) && !existing.has(id)
  })
}

function profileRowsToChatMessages(
  rows: NonNullable<ReturnType<typeof getMessagesForProfile>>,
): ChatMessage[] {
  return rows.map((message, index) => {
    const chat = toChatMessage(
      {
        id: Number(message.id) || index + 1,
        session_id: message.session_id,
        role: message.role,
        content: message.content,
        timestamp: message.timestamp,
        tool_calls: Array.isArray(message.tool_calls)
          ? message.tool_calls
          : typeof message.tool_calls === 'string'
            ? message.tool_calls
            : undefined,
        tool_call_id: message.tool_call_id,
        tool_name: message.tool_name,
        platform_message_id: message.platform_message_id,
      },
      { historyIndex: index },
    )
    return chat as ChatMessage
  })
}

function toUnixMsInt(value: number | undefined): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : 0
  if (n <= 0) return Date.now()
  // Daemon JSON expects int64 ms — fractional profile timestamps (sec*1000) fail.
  return Math.trunc(n)
}

function toBridgeMessages(
  rows: readonly AgentActivityDurableMessage[],
): HermesBridgeActivityMessage[] {
  return rows.map((row) => {
    const role =
      row.role === 'assistant_thinking' ? 'assistant' : row.role || 'assistant'
    const kind =
      row.kind === 'reasoning' || row.role === 'assistant_thinking'
        ? 'reasoning'
        : row.kind === 'tool_call' || row.kind === 'tool'
          ? 'tool_call'
          : 'text'
    const status =
      typeof row.status === 'string' && row.status.trim()
        ? row.status.trim()
        : 'completed'
    return {
      messageId: row.messageId,
      turnId: row.turnId?.trim() || `turn-${row.messageId}`,
      role,
      kind,
      status,
      payload:
        row.payload && typeof row.payload === 'object'
          ? (row.payload as Record<string, unknown>)
          : {},
      occurredAtUnixMs: toUnixMsInt(row.occurredAtUnixMs),
    }
  })
}

function groupByTurnId(
  messages: readonly HermesBridgeActivityMessage[],
): Map<string, HermesBridgeActivityMessage[]> {
  const groups = new Map<string, HermesBridgeActivityMessage[]>()
  for (const message of messages) {
    const key = message.turnId.trim() || `turn-${message.messageId}`
    const list = groups.get(key)
    if (list) list.push(message)
    else groups.set(key, [message])
  }
  return groups
}

export function loadHermesStateActivityForBackfill(input: {
  gatewaySessionId: string
  profileName: string
  limit?: number
}): AgentActivityDurableMessage[] {
  const gatewaySessionId = input.gatewaySessionId.trim()
  const profileName = input.profileName.trim() || 'default'
  if (!gatewaySessionId) return []
  const rows = getMessagesForProfile(
    profileName,
    gatewaySessionId,
    input.limit && input.limit > 0 ? input.limit : 1000,
  )
  if (!rows || rows.length === 0) return []
  return hermesHistoryMessagesToActivity({
    workspaceId: hermesDaemonWorkspaceId(profileName),
    agentSessionId: gatewaySessionId,
    messages: profileRowsToChatMessages(rows),
  })
}

async function writeMissingActivity(input: {
  gatewaySessionId: string
  profileName: string
  missing: readonly AgentActivityDurableMessage[]
}): Promise<HermesDaemonBackfillResult> {
  const bridgeMessages = toBridgeMessages(input.missing)
  if (bridgeMessages.length === 0) {
    return {
      attempted: true,
      wrote: 0,
      latestVersion: 0,
      reason: 'already_complete',
    }
  }

  let wrote = 0
  let latestVersion = 0
  for (const [turnId, messages] of groupByTurnId(bridgeMessages)) {
    const result = await persistHermesActivityToDaemon({
      agentSessionId: input.gatewaySessionId,
      profileName: input.profileName,
      turnId,
      settled: true,
      outcome: 'completed',
      messages,
    })
    if (result.ok) {
      wrote += messages.length
      if (result.latestVersion > latestVersion) {
        latestVersion = result.latestVersion
      }
    }
  }

  return {
    attempted: true,
    wrote,
    latestVersion,
    reason: wrote > 0 ? 'wrote' : 'failed',
  }
}

/**
 * Import missing state.db turns into daemon for a mapped Hermes session.
 * Idempotent: skips messageIds already present in daemonMessages.
 */
export async function ensureHermesDaemonBackfill(input: {
  gatewaySessionId: string
  profileName: string
  daemonMessages: readonly AgentActivityDurableMessage[]
  limit?: number
}): Promise<HermesDaemonBackfillResult> {
  const gatewaySessionId = input.gatewaySessionId.trim()
  const profileName = input.profileName.trim() || 'default'
  if (!gatewaySessionId) {
    return {
      attempted: false,
      wrote: 0,
      latestVersion: 0,
      reason: 'no_state_rows',
    }
  }
  if (!process.env.AGORAX_MANAGED_AGENT_URL?.trim()) {
    return {
      attempted: false,
      wrote: 0,
      latestVersion: 0,
      reason: 'daemon_unconfigured',
    }
  }

  const key = flightKey(profileName, gatewaySessionId)
  const existing = inflight.get(key)
  if (existing) return existing

  const run = (async (): Promise<HermesDaemonBackfillResult> => {
    try {
      const stateActivity = loadHermesStateActivityForBackfill({
        gatewaySessionId,
        profileName,
        limit: input.limit,
      })
      if (stateActivity.length === 0) {
        return {
          attempted: false,
          wrote: 0,
          latestVersion: 0,
          reason: 'no_state_rows',
        }
      }
      if (
        !hermesDaemonNeedsBackfill({
          daemonMessages: input.daemonMessages,
          stateActivity,
        })
      ) {
        return {
          attempted: false,
          wrote: 0,
          latestVersion: 0,
          reason: 'already_complete',
        }
      }
      const missing = filterMissingHermesActivity({
        daemonMessages: input.daemonMessages,
        stateActivity,
      })
      if (missing.length === 0) {
        return {
          attempted: false,
          wrote: 0,
          latestVersion: 0,
          reason: 'already_complete',
        }
      }
      return await writeMissingActivity({
        gatewaySessionId,
        profileName,
        missing,
      })
    } catch (error) {
      console.warn('[hermes-daemon-backfill] import failed', error)
      return {
        attempted: true,
        wrote: 0,
        latestVersion: 0,
        reason: 'failed',
      }
    } finally {
      inflight.delete(key)
    }
  })()

  inflight.set(key, run)
  return run
}

/** Test-only: clear single-flight registry. */
export function resetHermesDaemonBackfillFlightsForTests(): void {
  inflight.clear()
}
