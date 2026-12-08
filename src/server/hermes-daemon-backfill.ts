/**
 * Lazy state.db → daemon agent.db import for mapped Hermes 1:1 sessions.
 * Gateway stays execution-only; display SoT remains daemon after import.
 *
 * Performance architecture:
 * - Hot reads first check a lightweight SQLite aggregate watermark
 *   (COUNT / userCount / MAX(id)) without reading content/tool_calls blobs.
 * - An in-memory LRU cache (`syncedWatermarkByKey`) skips full table reads,
 *   regex stripping, and HTTP POSTs when state.db has not advanced since the
 *   last confirmed sync.
 * - Missing turns are imported in a single HTTP POST (`batchImport: true`),
 *   eliminating the O(N turns) serial HTTP round-trip bottleneck.
 */

import type { AgentActivityDurableMessage } from '@agorax/agent-activity-core'
import { hermesHistoryMessagesToActivity } from '@/lib/hermes-history-to-activity'
import type { ChatMessage } from '@/screens/chat/types'
import { toChatMessage } from './hermes-api'
import {
  hermesDaemonWorkspaceId,
  listHermesDaemonProfileCandidates,
  persistHermesActivityToDaemon,
  type HermesBridgeActivityMessage,
} from './hermes-daemon-bridge'
import {
  getMessagesForProfile,
  getSessionMessageWatermarkForProfile,
  type ProfileSessionMessageWatermark,
} from './profiles-browser'

type SyncedWatermarkEntry = {
  maxRowId: number
  userCount: number
  totalCount: number
  daemonVersion: number
}

const MAX_SYNCED_WATERMARK_ENTRIES = 512

const inflight = new Map<string, Promise<HermesDaemonBackfillResult>>()
const syncedWatermarkByKey = new Map<string, SyncedWatermarkEntry>()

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

function getCachedWatermark(key: string): SyncedWatermarkEntry | null {
  const entry = syncedWatermarkByKey.get(key)
  if (!entry) return null
  // Refresh LRU recency.
  syncedWatermarkByKey.delete(key)
  syncedWatermarkByKey.set(key, entry)
  return entry
}

function setCachedWatermark(key: string, entry: SyncedWatermarkEntry): void {
  if (syncedWatermarkByKey.has(key)) {
    syncedWatermarkByKey.delete(key)
  } else if (syncedWatermarkByKey.size >= MAX_SYNCED_WATERMARK_ENTRIES) {
    const oldestKey = syncedWatermarkByKey.keys().next().value
    if (typeof oldestKey === 'string') syncedWatermarkByKey.delete(oldestKey)
  }
  syncedWatermarkByKey.set(key, entry)
}

function latestDaemonVersion(
  messages: readonly AgentActivityDurableMessage[],
): number {
  let max = 0
  for (const row of messages) {
    if (typeof row.version === 'number' && row.version > max) {
      max = row.version
    }
  }
  return max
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

/**
 * Lightweight scan across known Hermes profiles for an unmapped (CLI/Swarm)
 * external session in state.db without reading message content blobs.
 */
export function findExternalHermesStateProfile(
  preferredProfile: string | null | undefined,
  sessionId: string,
): {
  profileName: string
  watermark: ProfileSessionMessageWatermark
} | null {
  const sid = sessionId.trim()
  if (!sid || sid === 'new' || sid === 'main') return null
  for (const profileName of listHermesDaemonProfileCandidates(preferredProfile)) {
    const watermark = getSessionMessageWatermarkForProfile(profileName, sid)
    if (watermark && watermark.totalCount > 0) {
      return { profileName, watermark }
    }
  }
  return null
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

  // Single HTTP POST batch import — Go daemon writes all settled turns and
  // messages in one transaction, eliminating O(N turns) serial round-trips.
  const result = await persistHermesActivityToDaemon({
    agentSessionId: input.gatewaySessionId,
    profileName: input.profileName,
    batchImport: true,
    settled: true,
    outcome: 'completed',
    messages: bridgeMessages,
  })

  if (result.ok) {
    return {
      attempted: true,
      wrote: bridgeMessages.length,
      latestVersion: result.latestVersion,
      reason: 'wrote',
    }
  }
  return {
    attempted: true,
    wrote: 0,
    latestVersion: 0,
    reason: 'failed',
  }
}

/**
 * Import missing state.db turns into daemon for a mapped Hermes session.
 * Idempotent: uses lightweight SQLite watermark fast-path to avoid full content
 * scans and HTTP POSTs when daemon is already up to date.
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
      // Fast path: lightweight aggregate SQL (COUNT / userCount / MAX(id))
      // without loading content or tool_calls blobs.
      const watermark = getSessionMessageWatermarkForProfile(
        profileName,
        gatewaySessionId,
      )
      if (watermark !== null && watermark.totalCount === 0) {
        return {
          attempted: false,
          wrote: 0,
          latestVersion: 0,
          reason: 'no_state_rows',
        }
      }

      const daemonUserCount = collectHermesUserMessageIds(
        input.daemonMessages,
      ).size
      const cached = getCachedWatermark(key)
      if (
        watermark &&
        cached &&
        cached.maxRowId === watermark.maxRowId &&
        cached.totalCount === watermark.totalCount &&
        input.daemonMessages.length > 0 &&
        daemonUserCount >= watermark.userCount
      ) {
        return {
          attempted: false,
          wrote: 0,
          latestVersion: Math.max(
            cached.daemonVersion,
            latestDaemonVersion(input.daemonMessages),
          ),
          reason: 'already_complete',
        }
      }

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
        const version = latestDaemonVersion(input.daemonMessages)
        if (watermark) {
          setCachedWatermark(key, {
            maxRowId: watermark.maxRowId,
            userCount: watermark.userCount,
            totalCount: watermark.totalCount,
            daemonVersion: version,
          })
        }
        return {
          attempted: false,
          wrote: 0,
          latestVersion: version,
          reason: 'already_complete',
        }
      }
      const missing = filterMissingHermesActivity({
        daemonMessages: input.daemonMessages,
        stateActivity,
      })
      if (missing.length === 0) {
        const version = latestDaemonVersion(input.daemonMessages)
        if (watermark) {
          setCachedWatermark(key, {
            maxRowId: watermark.maxRowId,
            userCount: watermark.userCount,
            totalCount: watermark.totalCount,
            daemonVersion: version,
          })
        }
        return {
          attempted: false,
          wrote: 0,
          latestVersion: version,
          reason: 'already_complete',
        }
      }
      const result = await writeMissingActivity({
        gatewaySessionId,
        profileName,
        missing,
      })
      if (result.reason === 'wrote' && watermark) {
        setCachedWatermark(key, {
          maxRowId: watermark.maxRowId,
          userCount: watermark.userCount,
          totalCount: watermark.totalCount,
          daemonVersion: result.latestVersion,
        })
      }
      return result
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

/** Test-only: clear single-flight and watermark cache registries. */
export function resetHermesDaemonBackfillFlightsForTests(): void {
  inflight.clear()
  syncedWatermarkByKey.clear()
}
