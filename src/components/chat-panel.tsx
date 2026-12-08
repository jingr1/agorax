/**
 * ChatPanel — in-flow right dock for non-chat routes.
 * Parent grid mounts this when open so main content shrinks (same contract
 * as ChatSidebar / MemoPanel), instead of covering the page.
 */
import { useCallback, useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { HugeiconsIcon } from '@hugeicons/react'
import {
  ArrowExpand01Icon,
  Cancel01Icon,
  PencilEdit02Icon,
} from '@hugeicons/core-free-icons'
import { AnimatePresence, motion } from 'motion/react'
import type { SessionMeta } from '@/screens/chat/types'
import { ChatScreen } from '@/screens/chat/chat-screen'
import { chatQueryKeys, moveHistoryMessages } from '@/screens/chat/chat-queries'
import { useProfiles } from '@/screens/chat/hooks/use-profiles'
import { useWorkspaceStore } from '@/stores/workspace-store'
import { Button } from '@/components/ui/button'
import {
  TooltipContent,
  TooltipProvider,
  TooltipRoot,
  TooltipTrigger,
} from '@/components/ui/tooltip'

export function ChatPanel() {
  const isOpen = useWorkspaceStore((s) => s.chatPanelOpen)
  const sessionKey = useWorkspaceStore((s) => s.chatPanelSessionKey)
  const { activeProfileName } = useProfiles()
  const setChatPanelOpen = useWorkspaceStore((s) => s.setChatPanelOpen)
  const setChatPanelSessionKey = useWorkspaceStore(
    (s) => s.setChatPanelSessionKey,
  )
  const navigate = useNavigate()
  const queryClient = useQueryClient()

  const [forcedSession, setForcedSession] = useState<{
    friendlyId: string
    sessionKey: string
  } | null>(null)

  const isNewChat = sessionKey === 'new'
  const activeFriendlyId = sessionKey || 'main'
  const forcedSessionKey =
    forcedSession?.friendlyId === activeFriendlyId
      ? forcedSession.sessionKey
      : undefined

  // Session list for the dropdown
  const sessionsQuery = useQuery({
    queryKey: chatQueryKeys.sessionsForProfile(activeProfileName),
    queryFn: async () => {
      const res = await fetch(
        `/api/sessions?profile=${encodeURIComponent(activeProfileName)}`,
      )
      if (!res.ok) return []
      const data = await res.json()
      return Array.isArray(data?.sessions)
        ? data.sessions
        : Array.isArray(data)
          ? data
          : []
    },
    staleTime: 10_000,
  })
  const sessions: Array<SessionMeta> = sessionsQuery.data ?? []

  // Current session title
  const activeSession = sessions.find((s) => s.friendlyId === activeFriendlyId)
  const panelTitle = activeSession
    ? activeSession.label ||
      activeSession.title ||
      activeSession.derivedTitle ||
      'Chat'
    : activeFriendlyId === 'main'
      ? 'Main Session'
      : isNewChat
        ? 'New Chat'
        : 'Chat'

  const handleSessionResolved = useCallback(
    (payload: { friendlyId: string; sessionKey: string }) => {
      moveHistoryMessages(
        queryClient,
        'new',
        'new',
        payload.friendlyId,
        payload.sessionKey,
      )
      setForcedSession({
        friendlyId: payload.friendlyId,
        sessionKey: payload.sessionKey,
      })
      setChatPanelSessionKey(payload.friendlyId)
    },
    [queryClient, setChatPanelSessionKey],
  )

  const handleExpand = useCallback(() => {
    setChatPanelOpen(false)
    navigate({
      to: '/chat/$sessionKey',
      params: { sessionKey: activeFriendlyId },
    })
  }, [activeFriendlyId, navigate, setChatPanelOpen])

  const handleClose = useCallback(() => {
    setChatPanelOpen(false)
  }, [setChatPanelOpen])

  const handleNewChat = useCallback(() => {
    setForcedSession(null)
    setChatPanelSessionKey('new')
  }, [setChatPanelSessionKey])

  const handleSelectSession = useCallback(
    (friendlyId: string) => {
      setForcedSession(null)
      setChatPanelSessionKey(friendlyId)
    },
    [setChatPanelSessionKey],
  )

  // Simple dropdown state
  const [showSessionList, setShowSessionList] = useState(false)

  if (!isOpen) return null

  return (
    <aside
      className="flex h-full min-h-0 w-[420px] max-w-[100vw] shrink-0 flex-col overflow-hidden border-l"
      style={{
        background: 'var(--theme-bg)',
        borderColor: 'var(--theme-border)',
      }}
      role="complementary"
      aria-label="Chat panel"
    >
      {/* Panel header */}
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-primary-200 px-3">
        <div className="flex min-w-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => setShowSessionList((v) => !v)}
            className="max-w-[200px] truncate text-xs font-medium text-primary-700 transition-colors hover:text-primary-900"
            title={panelTitle}
          >
            {panelTitle}
          </button>
        </div>
        <div className="flex items-center gap-0.5">
          <TooltipProvider>
            <TooltipRoot>
              <TooltipTrigger
                onClick={handleNewChat}
                render={
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    className="text-primary-600 hover:text-primary-900"
                    aria-label="New chat"
                  >
                    <HugeiconsIcon
                      icon={PencilEdit02Icon}
                      size={14}
                      strokeWidth={1.5}
                    />
                  </Button>
                }
              />
              <TooltipContent side="bottom">New chat</TooltipContent>
            </TooltipRoot>
            <TooltipRoot>
              <TooltipTrigger
                onClick={handleExpand}
                render={
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    className="text-primary-600 hover:text-primary-900"
                    aria-label="Expand to full chat"
                  >
                    <HugeiconsIcon
                      icon={ArrowExpand01Icon}
                      size={14}
                      strokeWidth={1.5}
                    />
                  </Button>
                }
              />
              <TooltipContent side="bottom">Full view</TooltipContent>
            </TooltipRoot>
          </TooltipProvider>
          <Button
            size="icon-sm"
            variant="ghost"
            onClick={handleClose}
            className="text-primary-600 hover:text-primary-900"
            aria-label="Close chat panel"
          >
            <HugeiconsIcon icon={Cancel01Icon} size={14} strokeWidth={1.5} />
          </Button>
        </div>
      </div>

      {/* Session switcher dropdown */}
      <AnimatePresence>
        {showSessionList && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.15 }}
            className="overflow-hidden border-b border-primary-200"
          >
            <div className="max-h-48 overflow-y-auto py-1">
              {sessions.map((s) => (
                <button
                  key={s.key}
                  type="button"
                  onClick={() => {
                    handleSelectSession(s.friendlyId)
                    setShowSessionList(false)
                  }}
                  className={`w-full truncate px-3 py-1.5 text-left text-xs transition-colors ${
                    s.friendlyId === activeFriendlyId
                      ? 'bg-accent-500/10 text-accent-600'
                      : 'text-primary-700 hover:bg-primary-100'
                  }`}
                >
                  {s.label || s.title || s.derivedTitle || s.friendlyId}
                </button>
              ))}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Chat content */}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        <ChatScreen
          key={activeFriendlyId}
          activeFriendlyId={activeFriendlyId}
          isNewChat={isNewChat}
          forcedSessionKey={forcedSessionKey}
          onSessionResolved={isNewChat ? handleSessionResolved : undefined}
          compact
          embedded
        />
      </div>
    </aside>
  )
}
