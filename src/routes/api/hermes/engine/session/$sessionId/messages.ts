import { createFileRoute } from '@tanstack/react-router'
import { json } from '@tanstack/react-start'
import { isAuthenticated } from '@/server/auth-middleware'
import { AgoraxManagedAgentHttpError } from '@/server/agent-runtime/agorax-managed-agent-http-client'
import { findHermesDaemonMessages } from '@/server/hermes-daemon-bridge'
import {
  ensureHermesDaemonBackfill,
  findExternalHermesStateProfile,
  loadHermesStateActivityForBackfill,
} from '@/server/hermes-daemon-backfill'
import {
  patchAgoraxRunMapping,
  resolveHermesDaemonSessionLookup,
} from '@/server/agorax-run-mapping'

const MAX_MESSAGE_PAGE_LIMIT = 1000

function parseVersionQuery(
  url: URL,
): { afterVersion?: number; limit?: number } | { error: string } {
  const afterVersionRaw = url.searchParams.get('afterVersion')
  let afterVersion: number | undefined
  if (afterVersionRaw !== null && afterVersionRaw !== '') {
    const parsed = Number(afterVersionRaw)
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      return { error: 'afterVersion must be a non-negative integer' }
    }
    afterVersion = parsed
  }
  const limitRaw = url.searchParams.get('limit')
  let limit: number | undefined
  if (limitRaw !== null && limitRaw !== '') {
    const parsed = Number(limitRaw)
    if (
      !Number.isSafeInteger(parsed) ||
      parsed < 1 ||
      parsed > MAX_MESSAGE_PAGE_LIMIT
    ) {
      return {
        error: `limit must be an integer between 1 and ${MAX_MESSAGE_PAGE_LIMIT}`,
      }
    }
    limit = parsed
  }
  return { afterVersion, limit }
}

/**
 * Tutti-aligned Hermes message pages for session reconcile executor.
 *
 * - Mapped sessions: daemon agent.db display SoT + watermark fast-path backfill.
 * - Unmapped external sessions (CLI / Swarm history in state.db): read-only
 *   AgentActivityDurableMessage[] projection so frontend Hermes 1:1 uses a
 *   single Engine Reconcile read path without double-fetching /api/history.
 */
export const Route = createFileRoute(
  '/api/hermes/engine/session/$sessionId/messages',
)({
  server: {
    handlers: {
      GET: async ({ request, params }) => {
        if (!isAuthenticated(request)) {
          return json({ error: 'Unauthorized' }, { status: 401 })
        }
        const url = new URL(request.url)
        const profile = url.searchParams.get('profile')?.trim() || 'default'
        const sessionId = params.sessionId?.trim()
        if (!sessionId) {
          return json({ error: 'sessionId required' }, { status: 400 })
        }
        const query = parseVersionQuery(url)
        if ('error' in query) {
          return json({ error: query.error }, { status: 400 })
        }
        const baseUrl = process.env.AGORAX_MANAGED_AGENT_URL?.trim()
        try {
          const lookup = resolveHermesDaemonSessionLookup(sessionId)
          let hit = baseUrl
            ? await findHermesDaemonMessages({
                candidateSessionIds: lookup.candidateSessionIds,
                preferredProfile: profile,
                mappedProfile: lookup.mappedProfile,
                afterVersion: query.afterVersion,
                limit: query.limit,
              })
            : null

          // Self-heal legacy agorax_run_mapping rows missing profile_name so
          // subsequent reads hit O(1) without cross-profile probing.
          if (lookup.mapping && !lookup.mappedProfile && hit?.profileName) {
            try {
              patchAgoraxRunMapping(lookup.mapping.agentSessionId, {
                profileName: hit.profileName,
              })
            } catch {
              // Non-fatal cache healing
            }
          }

          // Mapped Hermes: import state.db gaps into daemon before reconcile.
          // Skip when paging afterVersion>0 — older pages are already canonical.
          if (
            baseUrl &&
            lookup.mapping &&
            (query.afterVersion === undefined || query.afterVersion === 0)
          ) {
            const gatewaySessionId = lookup.primarySessionId || sessionId
            const backfillProfile =
              hit?.profileName || lookup.mappedProfile || profile
            const backfill = await ensureHermesDaemonBackfill({
              gatewaySessionId,
              profileName: backfillProfile,
              daemonMessages: hit?.messages ?? [],
              limit: query.limit ?? 1000,
            })
            if (backfill.wrote > 0) {
              hit = await findHermesDaemonMessages({
                candidateSessionIds: lookup.candidateSessionIds,
                preferredProfile: backfillProfile,
                mappedProfile: backfillProfile,
                afterVersion: query.afterVersion,
                limit: query.limit,
              })
            }
          }

          if (hit) {
            return json({
              messages: hit.messages,
              latestVersion: hit.latestVersion,
              hasMore: hit.hasMore,
              daemonSessionId: hit.daemonSessionId,
              resolvedProfile: hit.profileName,
            })
          }

          // Unmapped external CLI / Swarm session in profile state.db:
          // project read-only activity directly so frontend stays single-path.
          if (!lookup.mapping) {
            const external = findExternalHermesStateProfile(profile, sessionId)
            if (external) {
              const all = loadHermesStateActivityForBackfill({
                gatewaySessionId: sessionId,
                profileName: external.profileName,
                limit: MAX_MESSAGE_PAGE_LIMIT,
              }).map((row, index) => ({
                ...row,
                agentSessionId: sessionId,
                sequence: index + 1,
                version: index + 1,
              }))
              const floor = query.afterVersion ?? 0
              const filtered =
                floor > 0 ? all.filter((row) => row.version > floor) : all
              const pageLimit = query.limit ?? MAX_MESSAGE_PAGE_LIMIT
              const page = filtered.slice(0, pageLimit)
              const latestVersion = all.length
              const lastPageVersion =
                page.length > 0 ? page[page.length - 1]!.version : floor
              return json({
                messages: page,
                latestVersion,
                hasMore: lastPageVersion < latestVersion && page.length > 0,
                daemonSessionId: sessionId,
                resolvedProfile: external.profileName,
                external: true,
              })
            }
          }

          if (!baseUrl) {
            return json(
              { error: 'Hermes daemon transport is not configured' },
              { status: 503 },
            )
          }

          return json(
            { error: 'workspace agent session not found' },
            { status: 404 },
          )
        } catch (error) {
          const status =
            error instanceof AgoraxManagedAgentHttpError && error.status === 404
              ? 404
              : 502
          return json(
            {
              error: error instanceof Error ? error.message : String(error),
            },
            { status },
          )
        }
      },
    },
  },
})
