import fs from 'fs'
import path from 'path'
import { appendPrivate, dataPath, ensurePrivateDir, writePrivateAtomic, withLockDir } from './home.js'

// The messages `listen --exec` still has to hand to its command, one JSON line each:
// { id, at, event }, `event` being the object the command gets on stdin. Written by every CLI
// command that receives (listen, send, queue --send, chat, pipe) as the message is stored, before
// its sender is told it arrived: the sender never sends it again, so a `listen` that was not
// running then, or was killed while the command ran, still runs it later. An entry leaves once
// its command finished (or was stopped for taking too long). A command killed with `listen` runs
// again at the next start: at least once, never lost.
const FILE = dataPath('exec-pending.jsonl')
const LOCK = FILE + '.lock'

// Kept for a week, and at most this many: a home whose `listen` never runs with --exec does not
// keep every message twice for ever.
export const MAX_ENTRIES = 1000
export const MAX_AGE_MS = 7 * 24 * 3_600_000

// ZX0_HISTORY=off (Agent Safe Mode): no message is written to disk, so none here either.
const off = () => process.env.ZX0_HISTORY === 'off'

// The entries still kept, and whether the file holds anything else (too old, or unreadable).
function read() {
  let text
  try { text = fs.readFileSync(FILE, 'utf8') } catch { return { entries: [], stale: false } }
  const oldest = Date.now() - MAX_AGE_MS
  const lines = text.split('\n').filter(Boolean)
  const entries = lines
    .map(line => { try { return JSON.parse(line) } catch { return null } })
    .filter(e => e && typeof e.id === 'string' && e.event && typeof e.event === 'object' && e.at > oldest)
  return { entries, stale: entries.length !== lines.length }
}

function withLock(fn) {
  ensurePrivateDir(path.dirname(FILE))
  return withLockDir(LOCK, fn)
}

function save(entries) {
  writePrivateAtomic(FILE, entries.map(e => JSON.stringify(e) + '\n').join(''))
}

// Keeps `event` (it has an `id`) once. False when it was there already, or could not be written:
// a full disk does not stop the message from being received.
export function add(event) {
  if (off() || typeof event?.id !== 'string') return false
  try {
    return withLock(() => {
      const { entries, stale } = read()
      if (entries.some(e => e.id === event.id)) return false
      const entry = { id: event.id, at: Date.now(), event }
      // Appended; the file is written anew only to leave out what is past its time or the limit.
      if (stale || entries.length >= MAX_ENTRIES) save([...entries, entry].slice(-MAX_ENTRIES))
      else appendPrivate(FILE, JSON.stringify(entry))
      return true
    })
  } catch {
    return false
  }
}

// Oldest first.
export function list() {
  if (off()) return []
  return read().entries
}

export function remove(id) {
  try {
    withLock(() => {
      const { entries, stale } = read()
      const rest = entries.filter(e => e.id !== id)
      if (rest.length !== entries.length || stale) save(rest)
    })
  } catch {}
}
