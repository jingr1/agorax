import { createFileRoute } from '@tanstack/react-router'
import { json } from '@tanstack/react-start'
import { isAuthenticated } from '@/server/auth-middleware'
import { AgoraxManagedAgentHttpError } from '@/server/agent-runtime/agorax-managed-agent-http-client'
import {
  findHermesDaemonSessionDetail,
  hermesDaemonWorkspaceId,
} from '@/server/hermes-daemon-bridge'
import { findExternalHermesStateProfile } from '@/server/hermes-daemon-backfill'
import {
  patchAgoraxRunMapping,
  resolveHermesDaemonSessionLookup,
} from '@/server/agorax-run-mapping'
import type { AgentActivityEditRetryAvailability } from '@agorax/agent-activity-core'

/**
 * Tutti-aligned Hermes session detail for authoritative reconcile fence.
 *
 * - Mapped sessions: reads daemon workspace `hermes:<profile>` with O(1)
 *   `mappedProfile` lookup (self-healing legacy rows missing `profile_name`).
 * - Unmapped external CLI / Swarm sessions in profile `state.db`: projects a
 *   read-only detail snapshot (`external: true`) so frontend Engine Reconcile
 *   does not 404 or fall back to a second `/api/history` fetch path.
 */
export const Route = createFileRoute(
  '/api/hermes/engine/session/$sessionId/detail',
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
        const baseUrl = process.env.AGORAX_MANAGED_AGENT_URL?.trim()
        try {
          const lookup = resolveHermesDaemonSessionLookup(sessionId)
          const hit = baseUrl
            ? await findHermesDaemonSessionDetail({
                candidateSessionIds: lookup.candidateSessionIds,
                preferredProfile: profile,
                mappedProfile: lookup.mappedProfile,
              })
            : null

          if (lookup.mapping && !lookup.mappedProfile && hit?.profileName) {
            try {
              patchAgoraxRunMapping(lookup.mapping.agentSessionId, {
                profileName: hit.profileName,
              })
            } catch {
              // Non-fatal cache healing
            }
          }

          if (hit) {
            const { detail } = hit
            const historyRevision = Math.max(
              0,
              typeof detail.session.messageVersion === 'number'
                ? detail.session.messageVersion
                : 0,
            )
            const editRetry: AgentActivityEditRetryAvailability = {
              supported: false,
              eligible: false,
              historyRevision,
              recoveryState: 'completed',
              availableActions: [],
            }
            return json({
              detail: {
                ...detail,
                editRetry,
                projection: 'authoritative',
                lifecycleCapabilitiesProjected: false,
              },
              daemonSessionId: hit.daemonSessionId,
              resolvedProfile: hit.profileName,
            })
          }

          // Unmapped external CLI / Swarm session in profile state.db:
          // synthesize a read-only settled detail snapshot so Engine reconcile
          // proceeds directly to GET /messages.
          if (!lookup.mapping) {
            const external = findExternalHermesStateProfile(profile, sessionId)
            if (external) {
              const now = external.watermark.lastTimestampMs || Date.now()
              const historyRevision = Math.max(1, external.watermark.totalCount)
              const editRetry: AgentActivityEditRetryAvailability = {
                supported: false,
                eligible: false,
                historyRevision,
                recoveryState: 'completed',
                availableActions: [],
              }
              return json({
                detail: {
                  session: {
                    agentSessionId: sessionId,
                    workspaceId: hermesDaemonWorkspaceId(external.profileName),
                    provider: 'hermes',
                    providerSessionId: sessionId,
                    lifecycle: 'ready',
                    activeTurnId: null,
                    messageVersion: historyRevision,
                    createdAtUnixMs: now,
                    updatedAtUnixMs: now,
                  },
                  turns: [],
                  childSessions: [],
                  editRetry,
                  projection: 'authoritative',
                  lifecycleCapabilitiesProjected: false,
                  external: true,
                },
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
