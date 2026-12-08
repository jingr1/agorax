/**
 * Quick scratchpad / memo notes for the floating capture UI.
 *
 * Product-owned Agorax data — not Hermes runtime state.
 * Default path: `<repo>/.agorax/scratchpad.json` (same tree as agent.db).
 */
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export type ScratchpadNote = {
  id: string
  text: string
  createdAt: number
}

type ScratchpadFile = {
  notes: Array<ScratchpadNote>
}

const MAX_NOTES = 200
const MAX_TEXT_LEN = 4000

/** Agorax checkout root (src/server → ../..). */
function repoRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
}

export function scratchpadPath(): string {
  const explicit = process.env.AGORAX_SCRATCHPAD_PATH?.trim()
  if (explicit) return path.resolve(explicit)

  // Test / operator override: put the file in a custom Agorax state dir.
  const stateDir = process.env.AGORAX_STATE_DIR?.trim()
  if (stateDir) return path.join(path.resolve(stateDir), 'scratchpad.json')

  return path.join(repoRoot(), '.agorax', 'scratchpad.json')
}

function emptyFile(): ScratchpadFile {
  return { notes: [] }
}

function readFile(): ScratchpadFile {
  const file = scratchpadPath()
  try {
    const raw = fs.readFileSync(file, 'utf8')
    const parsed = JSON.parse(raw) as ScratchpadFile
    if (!parsed || !Array.isArray(parsed.notes)) return emptyFile()
    return {
      notes: parsed.notes
        .filter(
          (n) =>
            n &&
            typeof n.id === 'string' &&
            typeof n.text === 'string' &&
            typeof n.createdAt === 'number',
        )
        .slice(0, MAX_NOTES),
    }
  } catch {
    return emptyFile()
  }
}

function writeFile(data: ScratchpadFile): void {
  const file = scratchpadPath()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8')
}

export function listScratchpadNotes(): Array<ScratchpadNote> {
  return readFile().notes
}

export function addScratchpadNote(text: string): ScratchpadNote {
  const trimmed = String(text || '').trim()
  if (!trimmed) {
    throw new Error('Note text is required')
  }
  if (trimmed.length > MAX_TEXT_LEN) {
    throw new Error(`Note too long (max ${MAX_TEXT_LEN} characters)`)
  }
  const note: ScratchpadNote = {
    id: randomUUID(),
    text: trimmed,
    createdAt: Date.now(),
  }
  const data = readFile()
  data.notes = [note, ...data.notes].slice(0, MAX_NOTES)
  writeFile(data)
  return note
}

export function deleteScratchpadNote(id: string): boolean {
  const data = readFile()
  const next = data.notes.filter((n) => n.id !== id)
  if (next.length === data.notes.length) return false
  data.notes = next
  writeFile(data)
  return true
}
