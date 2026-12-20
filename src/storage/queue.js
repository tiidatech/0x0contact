import fs from 'fs'
import path from 'path'
import { randomUUID } from 'crypto'
import { dataPath, ensurePrivateDir, appendPrivate, withLockDir } from './home.js'

const FILE = dataPath('queue.jsonl')
const TTL = 72 * 3_600_000 // 72時間

function ensureDir() {
  ensurePrivateDir(path.dirname(FILE))
}

// Several 0x0 processes may use one home (c0x0 mcp, send, chat, queue --send). A change reads the
// file, then replaces it whole: both under this lock, so that no append or removal of another
// process is lost, and the replacement is a rename, so that a reader never sees it half written.
const LOCK = FILE + '.lock'
function withLock(fn) {
  ensureDir()
  return withLockDir(LOCK, fn)
}

// type: 'pin'     → 自分の受信箱PIN経由（pinId, content, localId）
// type: 'contact' → 相手のPINに直接送る（theirNumber, pin, content）
// peer: on a public PIN, the requester (full key) a reply is for (ADR 0013)
export function append({ type, pinId = null, pinValueHash = null, theirNumber = null, pin = null, peer = null, content, localId = null }) {
  ensureDir()
  const item = {
    id: localId || randomUUID(),
    type,
    pinId,
    pinValueHash,
    theirNumber,
    pin,
    ...(peer ? { peer } : {}),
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

// true when it was still queued (so this process is the one that took it out).
export function remove(id) {
  return withLock(() => {
    const items = loadAll()
    const rest = items.filter(i => i.id !== id)
    if (rest.length === items.length) return false
    saveAll(rest)
    return true
  })
}

// Calls onChange whenever the queue file changes (another process of this home queued or sent
// something), checked every `ms`. A process that stays connected (listen, mcp, web) writes what
// another one queued on the connection it already holds. Returns stop().
export function watch(onChange, ms = 2_000) {
  const stamp = () => { try { const s = fs.statSync(FILE); return `${s.mtimeMs}:${s.size}:${s.ino}` } catch { return '' } }
  let last = stamp()
  const timer = setInterval(() => {
    const now = stamp()
    if (now === last) return
    last = now
    try { onChange() } catch {}
  }, ms)
  timer.unref?.()
  return () => clearInterval(timer)
}

// What waits for one address (a contact removed, so nothing goes out to them any more).
export function removeContact(theirNumber, pin) {
  return withLock(() => {
    const items = loadAll()
    const remaining = items.filter(item => !(item.type === 'contact' && item.theirNumber === theirNumber && item.pin === pin))
    if (remaining.length !== items.length) saveAll(remaining)
    return items.length - remaining.length
  })
}

// Every queued message, or those with these ids (`c0x0 queue --clear`, `--remove`).
export function removeAll(ids = null) {
  return withLock(() => {
    const items = loadAll()
    const remaining = ids ? items.filter(item => !ids.has(item.id)) : []
    if (remaining.length !== items.length) saveAll(remaining)
    return items.length - remaining.length
  })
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
