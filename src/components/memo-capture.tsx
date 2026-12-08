/**
 * Memo side panel + FAB — in-flow dock column (same layout contract as ChatSidebar /
 * ChatPanel): opening the panel shrinks main content instead of covering it.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { HugeiconsIcon } from '@hugeicons/react'
import {
  Cancel01Icon,
  Delete02Icon,
  StickyNote01Icon,
} from '@hugeicons/core-free-icons'
import { AnimatePresence, motion } from 'motion/react'
import { useWorkspaceStore } from '@/stores/workspace-store'
import { Button } from '@/components/ui/button'
import { toast } from '@/components/ui/toast'
import {
  TooltipContent,
  TooltipProvider,
  TooltipRoot,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'

/** Keep in sync with workspace-shell right-panel grid track. */
export const DESKTOP_MEMO_PANEL_WIDTH_PX = 420

type MemoNote = {
  id: string
  text: string
  createdAt: number
}

function formatTime(ts: number): string {
  try {
    return new Intl.DateTimeFormat(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(ts))
  } catch {
    return new Date(ts).toLocaleString()
  }
}

/** In-flow right dock — parent grid mounts this only when open. */
export function MemoPanel() {
  const setMemoPanelOpen = useWorkspaceStore((s) => s.setMemoPanelOpen)

  const [notes, setNotes] = useState<Array<MemoNote>>([])
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(false)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  const loadNotes = useCallback(async () => {
    setLoading(true)
    try {
      const res = await fetch('/api/scratchpad')
      if (!res.ok) throw new Error('Failed to load notes')
      const data = (await res.json()) as { notes?: Array<MemoNote> }
      setNotes(Array.isArray(data.notes) ? data.notes : [])
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Failed to load notes', {
        type: 'error',
      })
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadNotes()
    const t = window.setTimeout(() => inputRef.current?.focus(), 80)
    return () => window.clearTimeout(t)
  }, [loadNotes])

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault()
        setMemoPanelOpen(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [setMemoPanelOpen])

  const saveNote = useCallback(async () => {
    const text = draft.trim()
    if (!text || busy) return
    setBusy(true)
    try {
      const res = await fetch('/api/scratchpad', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      })
      const data = (await res.json().catch(() => ({}))) as {
        note?: MemoNote
        error?: string
      }
      if (!res.ok) throw new Error(data.error || 'Failed to save')
      if (data.note) setNotes((prev) => [data.note!, ...prev])
      setDraft('')
      toast('已记下', { type: 'success', duration: 1800 })
      inputRef.current?.focus()
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Failed to save', {
        type: 'error',
      })
    } finally {
      setBusy(false)
    }
  }, [busy, draft])

  const removeNote = useCallback(async (id: string) => {
    try {
      const res = await fetch('/api/scratchpad', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
      })
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string }
        throw new Error(data.error || 'Failed to delete')
      }
      setNotes((prev) => prev.filter((n) => n.id !== id))
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Failed to delete', {
        type: 'error',
      })
    }
  }, [])

  const handleClose = useCallback(() => {
    setMemoPanelOpen(false)
  }, [setMemoPanelOpen])

  return (
    <aside
      className="flex h-full min-h-0 w-[420px] max-w-[100vw] shrink-0 flex-col overflow-hidden border-l"
      style={{
        background: 'var(--theme-bg)',
        borderColor: 'var(--theme-border)',
      }}
      role="complementary"
      aria-label="Memo"
    >
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-primary-200 px-3">
        <div className="flex min-w-0 items-center gap-1.5">
          <HugeiconsIcon
            icon={StickyNote01Icon}
            size={15}
            strokeWidth={1.5}
          />
          <span className="truncate text-xs font-medium text-primary-700">
            便签
          </span>
          <span className="truncate text-[11px] text-primary-600">
            随时记下想法
          </span>
        </div>
        <Button
          size="icon-sm"
          variant="ghost"
          onClick={handleClose}
          className="text-primary-600 hover:text-primary-900"
          aria-label="Close memo panel"
        >
          <HugeiconsIcon icon={Cancel01Icon} size={14} strokeWidth={1.5} />
        </Button>
      </div>

      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-3 py-3">
          {loading && notes.length === 0 ? (
            <div className="py-8 text-center text-xs text-fg-muted">加载中…</div>
          ) : notes.length === 0 ? (
            <div className="py-8 text-center text-xs text-fg-muted">
              还没有便签，写下第一条吧
            </div>
          ) : (
            notes.map((note) => (
              <div
                key={note.id}
                className="group rounded-lg border border-border bg-card px-2.5 py-2"
              >
                <div className="whitespace-pre-wrap break-words text-[13px] leading-snug text-fg">
                  {note.text}
                </div>
                <div className="mt-1.5 flex items-center gap-2">
                  <span className="text-[10px] text-fg-muted">
                    {formatTime(note.createdAt)}
                  </span>
                  <span className="flex-1" />
                  <button
                    type="button"
                    className="inline-flex size-6 items-center justify-center rounded-md text-fg-muted opacity-0 transition-opacity hover:bg-card-2 hover:text-red-500 group-hover:opacity-100"
                    aria-label="Delete note"
                    onClick={() => void removeNote(note.id)}
                  >
                    <HugeiconsIcon
                      icon={Delete02Icon}
                      size={13}
                      strokeWidth={1.5}
                    />
                  </button>
                </div>
              </div>
            ))
          )}
        </div>

        <div className="relative z-40 shrink-0 border-t border-primary-200/60 bg-surface p-3">
          <textarea
            ref={inputRef}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            rows={4}
            placeholder="记下想法或问题…"
            spellCheck={false}
            disabled={busy}
            className={cn(
              'w-full resize-none rounded-xl border border-border bg-input px-3 py-2 text-[13px] leading-snug',
              'text-fg placeholder:text-fg-muted',
              'outline-none focus:border-accent',
              busy && 'opacity-60',
            )}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                e.preventDefault()
                void saveNote()
              }
            }}
          />
          <div className="mt-2 flex items-center gap-2">
            <span className="text-[10px] text-fg-muted">
              ⌘/Ctrl+Enter 保存 · Enter 换行
            </span>
            <span className="flex-1" />
            <Button
              size="sm"
              disabled={busy || !draft.trim()}
              onClick={() => void saveNote()}
            >
              记下
            </Button>
          </div>
        </div>
      </div>
    </aside>
  )
}

export function MemoPanelToggle() {
  const isOpen = useWorkspaceStore((s) => s.memoPanelOpen)
  const setMemoPanelOpen = useWorkspaceStore((s) => s.setMemoPanelOpen)

  return (
    <AnimatePresence>
      {!isOpen && (
        <motion.div
          initial={{ opacity: 0, scale: 0.8 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={{ opacity: 0, scale: 0.8 }}
          transition={{ duration: 0.15 }}
          className="fixed bottom-12 right-4 z-50"
        >
          <TooltipProvider>
            <TooltipRoot>
              <TooltipTrigger
                onClick={() => setMemoPanelOpen(true)}
                render={
                  <Button
                    id="agorax-memo-fab"
                    size="icon"
                    className="size-12 rounded-full bg-accent-500 text-white shadow-lg transition-all hover:bg-accent-600 active:scale-95"
                    aria-label="Open memo"
                  >
                    <HugeiconsIcon
                      icon={StickyNote01Icon}
                      size={22}
                      strokeWidth={1.5}
                    />
                  </Button>
                }
              />
              <TooltipContent side="left">
                <span>
                  便签 <kbd className="ml-1 text-[10px] opacity-60">⌘J</kbd>
                </span>
              </TooltipContent>
            </TooltipRoot>
          </TooltipProvider>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
