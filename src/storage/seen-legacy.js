import fs from 'fs'
import path from 'path'
import { createSeenIds } from '../core/legacy-ack.js'
import { DATA_DIR, ensurePrivateDir, withFileLock } from './home.js'

// Incoming legacy message ids already stored, per channel (seen-legacy.json; ADR 0010).
// Several processes of one home (listen, mcp, web, chat) may store ids at the same time. Each
// change reads the file and writes it back whole (through one shared temp name), so it runs under
// the file's lock: otherwise one process could write over an id another just added, and a resend
// of that message (its ACK lost on the way) would be stored a second time.
const seen = createSeenIds({
  fsImpl: { ...fs, mkdirSync: dir => ensurePrivateDir(dir) },
  pathImpl: path,
  baseDir: () => DATA_DIR
})
const FILE = path.join(DATA_DIR, 'seen-legacy.json')

// The message is already stored when its id is added: a lock that cannot be taken must not stop
// its ACK, so the id is then added without the lock, as before. (fn itself never throws: the
// file's own reads and writes are best effort, and adding an id twice changes nothing.)
function locked(fn) {
  try { return withFileLock(FILE, fn) } catch { return fn() }
}

export const has = (channel, id) => seen.has(channel, id)
export const add = (channel, id) => locked(() => seen.add(channel, id))
export const dropPrefix = prefix => locked(() => seen.dropPrefix(prefix))
