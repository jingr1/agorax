import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  addScratchpadNote,
  deleteScratchpadNote,
  listScratchpadNotes,
  scratchpadPath,
} from './scratchpad'

describe('scratchpad', () => {
  let prevStateDir: string | undefined
  let tempDir = ''

  beforeEach(() => {
    prevStateDir = process.env.AGORAX_STATE_DIR
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agorax-scratchpad-'))
    process.env.AGORAX_STATE_DIR = tempDir
  })

  afterEach(() => {
    if (prevStateDir === undefined) delete process.env.AGORAX_STATE_DIR
    else process.env.AGORAX_STATE_DIR = prevStateDir
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  it('starts empty and appends newest first', () => {
    expect(listScratchpadNotes()).toEqual([])
    const a = addScratchpadNote('first idea')
    const b = addScratchpadNote('second idea')
    const notes = listScratchpadNotes()
    expect(notes.map((n) => n.text)).toEqual(['second idea', 'first idea'])
    expect(notes[0]?.id).toBe(b.id)
    expect(notes[1]?.id).toBe(a.id)
    expect(fs.existsSync(scratchpadPath())).toBe(true)
  })

  it('rejects empty notes and deletes by id', () => {
    expect(() => addScratchpadNote('   ')).toThrow(/required/i)
    const note = addScratchpadNote('keep me')
    expect(deleteScratchpadNote('missing')).toBe(false)
    expect(deleteScratchpadNote(note.id)).toBe(true)
    expect(listScratchpadNotes()).toEqual([])
  })
})
