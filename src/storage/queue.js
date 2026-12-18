import fs from 'fs'
import path from 'path'
import { randomUUID } from 'crypto'
import { dataPath, ensurePrivateDir, appendPrivate } from './home.js'

const FILE = dataPath('queue.jsonl')
const TTL = 72 * 3_600_000 // 72時間

function ensureDir() {
  ensurePrivateDir(path.dirname(FILE))
}

// Several 0x0 processes may use one home (c0x0 mcp, send, chat, queue --send). A change reads the
// file, then replaces it whole: both under this lock, so that no append or removal of another
// process is lost, and the replacement is a rename, so that a reader never sees it half written.
const LOCK = FILE + '.lock'
const LOCK_STALE_MS = 5_000
function withLock(fn) {
  ensureDir()
  const until = Date.now() + 2_000
  for (;;) {
    try { fs.mkdirSync(LOCK); break } catch (e) {
      if (e.code !== 'EEXIST') throw e
      try { if (Date.now() - fs.statSync(LOCK).mtimeMs > LOCK_STALE_MS) { fs.rmdirSync(LOCK); continue } } catch {}
      if (Date.now() > until) break // carry on rather than lose the message
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
    }
  }
  try { return fn() } finally { try { fs.rmdirSync(LOCK) } catch {} }
}

// type: 'pin'     → 自分の受信箱PIN経由（pinId, content, localId）
// type: 'contact' → 相手のPINに直接送る（theirNumber, pin, content）
export function append({ type, pinId = null, pinValueHash = null, theirNumber = null, pin = null, content, localId = null }) {
  ensureDir()
  const item = {
    id: localId || randomUUID(),
    type,
    pinId,
    pinValueHash,
    theirNumber,
    pin,
    content,
    timestamp: Date.now(),
    expiresAt: Date.now() + TTL
  }
  withLock(() => appendPrivate(FILE, JSON.stringify(item)))
  return item
}

export function loadAll() {
  if (!fs.existsSync(FILE)) return []
  const now = Date.now()
  return fs.readFileSync(FILE, 'utf8')
    .split('\n').filter(Boolean)
    .map(line => { try { return JSON.parse(line) } catch { return null } })
    .filter(Boolean)
    .filter(item => item.expiresAt > now)
}

export function remove(id) {
  withLock(() => saveAll(loadAll().filter(i => i.id !== id)))
}

export function removeByPinId(pinId) {
  return withLock(() => {
  const items = loadAll()
  const remaining = items.filter(item => !(item.type === 'pin' && item.pinId === pinId))
  saveAll(remaining)
  return items.length - remaining.length
  })
}

export function removeByPinValueHash(pinId, pinValueHash) {
  return withLock(() => {
  const items = loadAll()
  const remaining = items.filter(item => !(
    item.type === 'pin' && item.pinId === pinId && item.pinValueHash === pinValueHash
  ))
  saveAll(remaining)
  return items.length - remaining.length
  })
}

export function removeAllPinMessages() {
  return withLock(() => {
    const items = loadAll()
    const remaining = items.filter(item => item.type !== 'pin')
    saveAll(remaining)
    return items.length - remaining.length
  })
}

export function purgeExpired() {
  withLock(() => {
    if (!fs.existsSync(FILE)) return
    const lines = fs.readFileSync(FILE, 'utf8').split('\n').filter(Boolean).length
    const live = loadAll() // already without the expired ones
    if (live.length !== lines) saveAll(live)
  })
}

function saveAll(items) {
  ensureDir()
  const tmp = `${FILE}.${process.pid}.tmp`
  fs.writeFileSync(tmp, items.length ? items.map(i => JSON.stringify(i)).join('\n') + '\n' : '', { mode: 0o600 })
  fs.renameSync(tmp, FILE)
}
