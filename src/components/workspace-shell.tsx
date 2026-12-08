/**
 * WorkspaceShell — persistent layout wrapper.
 *
 * ┌──────────┬──────────────────────────┐
 * │ Sidebar  │  Content (Outlet)        │
 * │ (nav +   │  (sub-page or chat)      │
 * │ sessions)│                          │
 * └──────────┴──────────────────────────┘
 *
 * The sidebar is always visible. Routes render in the content area.
 * Chat routes get the full ChatScreen treatment.
 * Non-chat routes show the sub-page content.
 */
import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useNavigate, useRouterState } from '@tanstack/react-router'
import { fetchClaudeAuthStatus, type AuthStatus } from '@/lib/claude-auth'
import { ConnectionStartupScreen } from '@/components/connection-startup-screen'
import { ErrorBoundary } from '@/components/error-boundary'
import { ChatSidebar } from '@/screens/chat/components/chat-sidebar'
import { useChatSessions } from '@/screens/chat/hooks/use-chat-sessions'
import { useWorkspaceStore } from '@/stores/workspace-store'
import { SIDEBAR_TOGGLE_EVENT } from '@/hooks/use-global-shortcuts'
import { useSwipeNavigation } from '@/hooks/use-swipe-navigation'
// Lazy: ChatPanel statically imports ChatScreen and with it the chat
// markdown pipeline; keeping it out of the eager entry means non-chat
// routes stop paying for chat at first paint. The chat route itself
// already lazy-loads ChatScreen through its own boundary.
const ChatPanel = lazy(() =>
  import('@/components/chat-panel').then((m) => ({ default: m.ChatPanel })),
)
const LoginScreen = lazy(() =>
  import('@/components/auth/login-screen').then((m) => ({
    default: m.LoginScreen,
  })),
)
import {
  DESKTOP_MEMO_PANEL_WIDTH_PX,
  MemoPanel,
  MemoPanelToggle,
} from '@/components/memo-capture'
import { MobileTabBar } from '@/components/mobile-tab-bar'
import { MobileHamburgerMenu } from '@/components/mobile-hamburger-menu'
import { MobilePageHeader } from '@/components/mobile-page-header'

import { MobileTerminalInput } from '@/components/terminal/mobile-terminal-input'
import { ClaudeReconnectBanner } from '@/components/claude-reconnect-banner'
import { useMobileKeyboard } from '@/hooks/use-mobile-keyboard'
import { SystemMetricsFooter } from '@/components/system-metrics-footer'
import { useSettings } from '@/hooks/use-settings'

const CommandPalette = lazy(() =>
  import('@/components/command-palette').then((m) => ({
    default: m.CommandPalette,
  })),
)
import { TerminalWorkspaceLazy } from '@/lib/terminal-workspace-lazy'
import { useTerminalPanelStore } from '@/stores/terminal-panel-store'
// ActivityTicker moved to dashboard-only (too noisy for global header)

export const DESKTOP_SIDEBAR_EXPANDED_WIDTH_PX = 200
export const DESKTOP_SIDEBAR_COLLAPSED_WIDTH_PX = 48
export const DESKTOP_SIDEBAR_BACKDROP_CLASS =
  'fixed left-0 bottom-0 top-[var(--titlebar-h,0px)] w-[200px] z-10 bg-black/10 backdrop-blur-[1px]'

type WorkspaceShellProps = {
  children?: React.ReactNode
}

export function WorkspaceShell({ children }: WorkspaceShellProps) {
  const navigate = useNavigate()
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  })
  const search = useRouterState({
    select: (state) => state.location.search,
  })
  const isElectron = useMemo(
    () =>
      typeof navigator !== 'undefined' && /Electron/.test(navigator.userAgent),
    [],
  )

  const { settings } = useSettings()
  const sidebarCollapsed = useWorkspaceStore((s) => s.sidebarCollapsed)
  const chatFocusMode = useWorkspaceStore((s) => s.chatFocusMode)
  const chatPanelOpen = useWorkspaceStore((s) => s.chatPanelOpen)
  const memoPanelOpen = useWorkspaceStore((s) => s.memoPanelOpen)
  const toggleSidebar = useWorkspaceStore((s) => s.toggleSidebar)
  const setSidebarCollapsed = useWorkspaceStore((s) => s.setSidebarCollapsed)
  const { onTouchStart, onTouchMove, onTouchEnd } = useSwipeNavigation()

  // ChatGPT-style: track visual viewport height for keyboard-aware layout
  useMobileKeyboard()

  const [creatingSession, setCreatingSession] = useState(false)
  const [isMobile, setIsMobile] = useState(() => {
    if (typeof window === 'undefined') return false
    return window.matchMedia('(max-width: 767px)').matches
  })

  // Slide transition direction tracking (mobile only)
  const [slideClass, setSlideClass] = useState<string>('')
  const prevTabIndexRef = useRef<number>(-1)

  // Map pathname to tab index (mirrors MOBILE_NAV_TABS order)
  const getTabIndex = useCallback((path: string): number => {
    if (path === '/dashboard') return 0
    if (path.startsWith('/chat') || path === '/new' || path === '/') return 1
    if (path.startsWith('/files')) return 2
    if (path.startsWith('/terminal')) return 3
    if (path.startsWith('/jobs')) return 4
    if (
      path.startsWith('/missions') ||
      path.startsWith('/mission-control')
    )
      return 5
    if (path.startsWith('/group-chat')) return 6
    if (
      path.startsWith('/agents') ||
      path.startsWith('/operations') ||
      path.startsWith('/profiles')
    )
      return 7
    if (path === '/swarm' || path.startsWith('/swarm2')) return 8
    if (path.startsWith('/echo-studio')) return 9
    if (path.startsWith('/memory')) return 10
    if (path.startsWith('/skills')) return 11
    if (path.startsWith('/mcp')) return 12
    if (path.startsWith('/settings')) return 13
    return -1
  }, [])

  const isClient = typeof window !== 'undefined'
  // Both SSR and client start with the same value to avoid hydration mismatch.
  // The ConnectionStartupScreen overlay verifies the real status on mount.
  const [authStatus, setAuthStatus] = useState<AuthStatus | null>(null)
  const [connectionVerified, setConnectionVerified] = useState(false)

  const authState = {
    checked: !isClient || connectionVerified,
    authenticated: authStatus?.authenticated ?? true,
    authRequired: authStatus?.authRequired ?? false,
  }

  const handleStartupConnected = useCallback((status: AuthStatus) => {
    setAuthStatus(status)
    setConnectionVerified(true)
  }, [])

  // Fallback startup verification in the shell itself.
  // This prevents a bad loading loop if the splash component gets stuck even
  // though /api/auth-check or /api/connection-status are already healthy.
  useEffect(() => {
    if (typeof window === 'undefined' || connectionVerified) return
    let cancelled = false

    const verify = async () => {
      try {
        const status = await fetchClaudeAuthStatus(3000)
        if (cancelled) return
        setAuthStatus(status)
        setConnectionVerified(true)
        return
      } catch {
        // Fall through to connection-status as a looser readiness signal.
      }

      try {
        const res = await fetch('/api/connection-status', { cache: 'no-store' })
        if (!res.ok || cancelled) return
        const data = (await res.json()) as {
          ok?: boolean
          chatReady?: boolean
          modelConfigured?: boolean
        }
        if (data?.ok || (data?.chatReady && data?.modelConfigured)) {
          setAuthStatus({ authenticated: true, authRequired: false })
          setConnectionVerified(true)
        }
      } catch {
        // Keep the startup screen if both checks fail.
      }
    }

    void verify()
    return () => {
      cancelled = true
    }
  }, [connectionVerified])

  // Never block the shell indefinitely behind the startup overlay.
  useEffect(() => {
    if (connectionVerified) return
    const timer = setTimeout(() => {
      setAuthStatus(
        (prev) => prev ?? { authenticated: true, authRequired: false },
      )
      setConnectionVerified(true)
    }, 3_000)
    return () => clearTimeout(timer)
  }, [connectionVerified])

  // Derive active session from URL
  const mobilePageTitle = (() => {
    if (pathname.startsWith('/terminal')) return 'Terminal'
    if (pathname.startsWith('/files')) return 'Files'
    if (pathname.startsWith('/jobs')) return 'Jobs'
    if (
      pathname.startsWith('/agents') ||
      pathname.startsWith('/operations')
    )
      return 'Agents'
    if (pathname.startsWith('/missions') || pathname.startsWith('/mission-control'))
      return 'Missions'
    if (pathname.startsWith('/swarm2') || pathname === '/swarm') return 'Swarm'
    if (pathname.startsWith('/echo-studio')) return 'Echo Studio'
    if (pathname.startsWith('/memory')) return 'Memory'
    if (pathname.startsWith('/skills')) return 'Skills'
    if (pathname.startsWith('/mcp')) return 'MCP'
    if (pathname.startsWith('/profiles')) return 'Agents'
    if (pathname.startsWith('/settings')) return 'Settings'
    if (pathname.startsWith('/debug')) return 'Debug'
    if (pathname.startsWith('/activity')) return 'Activity'
    return null
  })()

  const chatMatch = pathname.match(/^\/chat\/(.+)$/)
  const activeFriendlyId = chatMatch ? chatMatch[1] : 'main'
  const isOnChatRoute = Boolean(chatMatch) || pathname === '/new'
  const isOnTerminalRoute = pathname.startsWith('/terminal')
  const [terminalMounted, setTerminalMounted] = useState(isOnTerminalRoute)

  useEffect(
    function mountFullscreenTerminalOnFirstVisit() {
      if (isOnTerminalRoute) {
        setTerminalMounted(true)
        // Fullscreen terminal and chat bottom panel must not both host a
        // TerminalWorkspace — they share tab/session state and race PTY attach.
        useTerminalPanelStore.getState().setPanelOpen(false)
      }
    },
    [isOnTerminalRoute],
  )
  const isEmbeddedSurface =
    (search as any)?.embed === '1' ||
    (search as any)?.embed === 'true' ||
    (search as any)?.mode === 'embed'
  const isChromeFreeSurface = isEmbeddedSurface
  const hideChatSidebar = isOnChatRoute && chatFocusMode
  const showDesktopSidebarBackdrop =
    !isChromeFreeSurface && !isMobile && !isOnChatRoute && !sidebarCollapsed
  const showDesktopSidebar =
    !isChromeFreeSurface && !isMobile && !hideChatSidebar
  // Right dock (memo or chat panel) participates in the grid so main/chat
  // shrinks — same auto-scale contract as the left ChatSidebar.
  const showDesktopRightPanel =
    !isChromeFreeSurface &&
    !isMobile &&
    (memoPanelOpen || (!isOnChatRoute && chatPanelOpen))

  const isNewChat = activeFriendlyId === 'new'

  // The reconnect banner checks Hermes gateway health. External runtimes
  // (claude-code, codex, deepseek-harness, opencode) talk to their own
  // adapters and should not show this banner.
  const isOnExternalAgentRoute = pathname.startsWith('/chat/agent/')

  // Sessions state — shared semantic source for sidebar and chat header
  const {
    sessions,
    sessionsLoading,
    sessionsFetching,
    sessionsError,
    refetchSessions,
  } = useChatSessions({
    activeFriendlyId,
    isNewChat,
  })

  const startNewChat = useCallback(() => {
    setCreatingSession(true)
    navigate({ to: '/chat/$sessionKey', params: { sessionKey: 'new' } }).then(
      () => {
        setCreatingSession(false)
      },
    )
  }, [navigate])

  const handleSelectSession = useCallback(() => {
    // On mobile, collapse sidebar after selecting
    if (window.innerWidth < 768) {
      setSidebarCollapsed(true)
    }
  }, [setSidebarCollapsed])

  const handleActiveSessionDelete = useCallback(() => {
    navigate({ to: '/chat/$sessionKey', params: { sessionKey: 'main' } })
  }, [navigate])

  useEffect(() => {
    const media = window.matchMedia('(max-width: 767px)')
    const update = () => setIsMobile(media.matches)
    update()
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])

  useEffect(() => {
    if (typeof document === 'undefined') return
    const titlebarHeight = isElectron ? '40px' : '0px'
    document.documentElement.style.setProperty('--titlebar-h', titlebarHeight)
    return () => {
      document.documentElement.style.removeProperty('--titlebar-h')
    }
  }, [isElectron])

  // Keep mobile sidebar state closed after resize and route changes.
  useEffect(() => {
    if (!isMobile) return
    setSidebarCollapsed(true)
  }, [isMobile, pathname, setSidebarCollapsed])

  // Slide transitions on mobile tab navigation
  useEffect(() => {
    if (!isMobile) return
    const currentIdx = getTabIndex(pathname)
    const prevIdx = prevTabIndexRef.current

    if (prevIdx !== -1 && currentIdx !== -1 && currentIdx !== prevIdx) {
      // Navigate right (higher index) = slide left; left = slide right
      const direction =
        currentIdx > prevIdx ? 'slide-enter-left' : 'slide-enter-right'
      setSlideClass(direction)
      // Remove class after animation completes
      const timer = setTimeout(() => setSlideClass(''), 250)
      prevTabIndexRef.current = currentIdx
      return () => clearTimeout(timer)
    }

    prevTabIndexRef.current = currentIdx
    return undefined
  }, [isMobile, pathname, getTabIndex])

  // Listen for global sidebar toggle shortcut
  useEffect(() => {
    function handleToggleEvent() {
      if (isMobile) {
        setSidebarCollapsed(true)
        return
      }
      toggleSidebar()
    }
    window.addEventListener(SIDEBAR_TOGGLE_EVENT, handleToggleEvent)
    return () =>
      window.removeEventListener(SIDEBAR_TOGGLE_EVENT, handleToggleEvent)
  }, [isMobile, setSidebarCollapsed, toggleSidebar])

  // Embedded surfaces should behave like normal web pages, not app-shell panes.
  if (isChromeFreeSurface) {
    return <>{children}</>
  }

  // Show login screen if auth is required and not authenticated
  if (authState.authRequired && !authState.authenticated) {
    return (
      <Suspense fallback={null}>
        <LoginScreen />
      </Suspense>
    )
  }

  const shellStyle: React.CSSProperties & Record<'--titlebar-h', string> = {
    height: 'var(--vvh, 100dvh)',
    paddingTop: isElectron ? 40 : 0,
    '--titlebar-h': isElectron ? '40px' : '0px',
  }

  return (
    <>
      <div
        className="workspace-shell relative overflow-hidden theme-bg theme-text"
        style={shellStyle}
      >
        <ClaudeReconnectBanner
          enabled={authState.checked && !isOnExternalAgentRoute}
        />
        {/* Electron: native-style title bar (absolute over the padding) */}
        {isElectron && (
          <div
            className="absolute inset-x-0 top-0 flex h-10 items-center border-b border-primary-200 z-40"
            style={
              {
                WebkitAppRegion: 'drag',
                background: 'var(--theme-sidebar)',
              } as React.CSSProperties
            }
          >
            {/* Traffic light spacer (left ~78px for macOS buttons) */}
            <div className="w-[78px] shrink-0" />
            {/* Centered title */}
            <div className="flex-1 text-center">
              <span
                className="text-[13px] font-medium select-none"
                style={{ color: 'var(--theme-accent, #B98A44)' }}
              >
                Agorax
              </span>
            </div>
            {/* Right spacer to balance */}
            <div className="w-[78px] shrink-0" />
          </div>
        )}
        <div
          className="grid h-full grid-cols-1 grid-rows-[minmax(0,1fr)] overflow-hidden"
          style={
            !isMobile && showDesktopRightPanel
              ? {
                  gridTemplateColumns: showDesktopSidebar
                    ? `auto minmax(0, 1fr) ${DESKTOP_MEMO_PANEL_WIDTH_PX}px`
                    : `minmax(0, 1fr) ${DESKTOP_MEMO_PANEL_WIDTH_PX}px`,
                }
              : !isMobile && showDesktopSidebar
                ? { gridTemplateColumns: 'auto minmax(0, 1fr)' }
                : undefined
          }
        >
          {/* Activity ticker bar */}
          {/* Persistent sidebar */}
          {showDesktopSidebar && (
            <div className="relative z-30">
              <ChatSidebar
                activeFriendlyId={activeFriendlyId}
                creatingSession={creatingSession}
                onCreateSession={startNewChat}
                isCollapsed={sidebarCollapsed}
                onToggleCollapse={toggleSidebar}
                onSelectSession={handleSelectSession}
                onActiveSessionDelete={handleActiveSessionDelete}
              />
            </div>
          )}

          {/* Main content area — renders the matched route */}
          <main
            onTouchStart={isMobile ? onTouchStart : undefined}
            onTouchMove={isMobile ? onTouchMove : undefined}
            onTouchEnd={isMobile ? onTouchEnd : undefined}
            className={[
              'app-surface h-full min-h-0 min-w-0 overflow-x-hidden relative',
              isOnChatRoute ? 'overflow-hidden' : 'overflow-y-auto',
              isMobile && !isOnChatRoute
                ? 'pb-[calc(var(--tabbar-h,80px)+0.5rem)]'
                : !isMobile &&
                    !isChromeFreeSurface &&
                    !isOnChatRoute &&
                    settings.showSystemMetricsFooter
                  ? 'pb-7'
                  : '',
            ].join(' ')}
            data-tour="chat-area"
          >
            {/* Persistent terminal — stays mounted to preserve session across navigation */}
            <div
              className="flex flex-col"
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                right: 0,
                // inset:0 would extend through main's tab-bar padding (abspos resolves
                // against the padding box), putting the mobile input bar behind the
                // fixed tab bar. --tabbar-h is live: 0px whenever the bar hides.
                bottom: isMobile ? 'var(--tabbar-h, 80px)' : 0,
                visibility: isOnTerminalRoute ? 'visible' : 'hidden',
                pointerEvents: isOnTerminalRoute ? 'auto' : 'none',
                zIndex: isOnTerminalRoute ? 1 : -1,
              }}
            >
              {isMobile && isOnTerminalRoute && (
                <MobilePageHeader title="Terminal" />
              )}
              <div className="flex-1 min-h-0 overflow-hidden">
                {terminalMounted ? (
                  <ErrorBoundary
                    className="h-full"
                    title="Terminal unavailable"
                    description="The terminal module failed to load. Other pages still work — reload or visit /terminal later."
                  >
                    <Suspense fallback={null}>
                      <TerminalWorkspaceLazy
                        mode="fullscreen"
                        panelVisible={isOnTerminalRoute}
                      />
                    </Suspense>
                  </ErrorBoundary>
                ) : null}
              </div>
              {/* Mobile input bar — only mount on the terminal route.
                  It uses fixed bottom positioning, so if it stays mounted while
                  hidden it leaks onto other mobile pages like Operations. */}
              {isMobile && isOnTerminalRoute && <MobileTerminalInput />}
            </div>

            <div
              className={[
                'page-transition flex flex-col',
                isChromeFreeSurface ? 'min-h-full' : 'h-full',
                slideClass,
                isOnTerminalRoute ? 'hidden' : '',
              ]
                .filter(Boolean)
                .join(' ')}
            >
              {isMobile &&
                !isChromeFreeSurface &&
                !isOnChatRoute &&
                !isOnTerminalRoute &&
                mobilePageTitle && <MobilePageHeader title={mobilePageTitle} />}
              {children}
            </div>
          </main>

          {/* Right dock — in-flow so main/chat auto-scales (memo ⊕ chat panel) */}
          {showDesktopRightPanel && memoPanelOpen ? <MemoPanel /> : null}
          {showDesktopRightPanel && !memoPanelOpen && !isOnChatRoute ? (
            <Suspense fallback={null}>
              <ChatPanel />
            </Suspense>
          ) : null}
        </div>

        {/* Memo FAB — hidden while the docked panel is open */}
        {!isChromeFreeSurface && !isMobile && <MemoPanelToggle />}

        {showDesktopSidebarBackdrop ? (
          <button
            type="button"
            aria-label="Collapse navigation sidebar"
            onClick={() => setSidebarCollapsed(true)}
            className={DESKTOP_SIDEBAR_BACKDROP_CLASS}
          />
        ) : null}

        {!authState.checked ? (
          <ConnectionStartupScreen onConnected={handleStartupConnected} />
        ) : null}
      </div>

      {!isChromeFreeSurface ? <MobileHamburgerMenu /> : null}
      {!isChromeFreeSurface ? <MobileTabBar /> : null}
      {!isChromeFreeSurface &&
      !isMobile &&
      !isOnChatRoute &&
      settings.showSystemMetricsFooter ? (
        <SystemMetricsFooter
          leftOffsetPx={
            sidebarCollapsed
              ? DESKTOP_SIDEBAR_COLLAPSED_WIDTH_PX
              : DESKTOP_SIDEBAR_EXPANDED_WIDTH_PX
          }
        />
      ) : null}
      {!isChromeFreeSurface ? (
        <Suspense fallback={null}>
          <CommandPalette pathname={pathname} sessions={sessions} />
        </Suspense>
      ) : null}
    </>
  )
}
