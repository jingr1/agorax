import { createFileRoute } from '@tanstack/react-router'
import { json } from '@tanstack/react-start'
import { isAuthenticated } from '../../server/auth-middleware'
import { requireJsonContentType } from '../../server/rate-limit'
import {
  addScratchpadNote,
  deleteScratchpadNote,
  listScratchpadNotes,
} from '../../server/scratchpad'

export const Route = createFileRoute('/api/scratchpad')({
  server: {
    handlers: {
      GET: async ({ request }) => {
        if (!isAuthenticated(request)) {
          return json({ error: 'Unauthorized' }, { status: 401 })
        }
        return json({ notes: listScratchpadNotes() })
      },
      POST: async ({ request }) => {
        if (!isAuthenticated(request)) {
          return json({ error: 'Unauthorized' }, { status: 401 })
        }
        const csrf = requireJsonContentType(request)
        if (csrf) return csrf
        try {
          const body = (await request.json().catch(() => ({}))) as {
            text?: unknown
          }
          const note = addScratchpadNote(
            typeof body.text === 'string' ? body.text : '',
          )
          return json({ ok: true, note })
        } catch (error) {
          const message =
            error instanceof Error ? error.message : 'Failed to save note'
          return json({ error: message }, { status: 400 })
        }
      },
      DELETE: async ({ request }) => {
        if (!isAuthenticated(request)) {
          return json({ error: 'Unauthorized' }, { status: 401 })
        }
        const csrf = requireJsonContentType(request)
        if (csrf) return csrf
        try {
          const body = (await request.json().catch(() => ({}))) as {
            id?: unknown
          }
          const id = typeof body.id === 'string' ? body.id.trim() : ''
          if (!id) {
            return json({ error: 'id is required' }, { status: 400 })
          }
          const ok = deleteScratchpadNote(id)
          if (!ok) {
            return json({ error: 'Note not found' }, { status: 404 })
          }
          return json({ ok: true })
        } catch (error) {
          const message =
            error instanceof Error ? error.message : 'Failed to delete note'
          return json({ error: message }, { status: 500 })
        }
      },
    },
  },
})
