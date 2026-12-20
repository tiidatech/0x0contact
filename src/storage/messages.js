import fs from 'fs'
import path from 'path'
import { randomUUID } from 'crypto'
import { hashPin } from '../core/pin.js'
import { contactLogFile } from '../core/contact-history.js'
import { DATA_DIR, dataPath, appendPrivate } from './home.js'
import { ensureHistoryMigrated } from './history-migration.js'

const BASE = dataPath('messages')

// ZX0_HISTORY=off (set by Agent Safe Mode): no message history is written or read.
const historyOff = () => process.env.ZX0_HISTORY === 'off'

function dirForPin(pinValue) {
  ensureHistoryMigrated()
  return path.join(BASE, hashPin(pinValue))
}

// pubKeyHex 指定時は玄関PINサブスレッド、未指定は通常スレッド
function logFile(pinValue, pubKeyHex = null) {
  const base = dirForPin(pinValue)
  if (pubKeyHex) return path.join(base, pubKeyHex.slice(0, 16), 'log.jsonl')
  return path.join(base, 'log.jsonl')
}

function contactLog(contactId) {
  ensureHistoryMigrated()
  return contactLogFile(path, DATA_DIR, contactId)
}

// The rest of this file comes in two kinds: by my own PIN (append, list, …) and by contact id
// (appendContact, listContact, …), in separate directories so they can never mix (ADR 0012).

// `timestamp` / `localId` (optional): an own message delivered later keeps the time it was sent
// and the id the UI knows it by (ADR 0010).
export function append(pinValue, message = {}) {
  appendTo(logFile(pinValue, message.pubKeyHex), message)
}

export function appendContact(contactId, message = {}) {
  appendTo(contactLog(contactId), { ...message, pubKeyHex: null })
}

function appendTo(file, { from, content, isMine, type, filename, mimeType, pubKeyHex = null, timestamp = null, localId = null }) {
  if (historyOff()) return
  const safeFrom = String(from || '').replace(/[\n\r]/g, '').slice(0, 100)
  const safeContent = content != null ? String(content).slice(0, 65536) : undefined
  const record = {
    id: randomUUID(),
    from: safeFrom,
    timestamp: Number.isFinite(timestamp) ? timestamp : Date.now(),
    isMine
  }
  if (typeof localId === 'string' && localId) record.localId = localId.slice(0, 64)
  if (pubKeyHex) record.pubKeyHex = pubKeyHex
  if (safeContent !== undefined) record.content = safeContent
  if (type) record.type = String(type).slice(0, 20)
  if (filename) record.filename = String(filename).slice(0, 255)
  if (mimeType) record.mimeType = String(mimeType).slice(0, 100)
  appendPrivate(file, JSON.stringify(record))
}

export function list(pinValue, limit = 100, pubKeyHex = null) {
  return listFrom(logFile(pinValue, pubKeyHex), limit)
}

export function listContact(contactId, limit = 100) {
  return listFrom(contactLog(contactId), limit)
}

// The chat is gone with the contact.
export function removeContact(contactId) {
  fs.rmSync(path.dirname(contactLog(contactId)), { recursive: true, force: true })
}

function listFrom(file, limit) {
  if (historyOff() || !fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(line => { try { return JSON.parse(line) } catch { return null } })
    .filter(Boolean)
    .slice(-limit)
}

// 玄関PIN: サブスレッド一覧（接続者リスト）を返す
export function listLobbyThreads(pinValue) {
  const base = dirForPin(pinValue)
  if (!fs.existsSync(base)) return []
  return fs.readdirSync(base)
    .filter(name => fs.statSync(path.join(base, name)).isDirectory())
    .map(shortKey => {
      const msgs = list(pinValue, 1, shortKey)
      const latest = msgs[msgs.length - 1] || null
      return { pubKeyHex: shortKey, latest, count: list(pinValue, 1000, shortKey).length }
    })
}

// A public PIN's messages from every requester, oldest first. Each carries the key of the
// requester whose thread it is in: the full key when `listen` wrote it, else the first 16 hex
// characters (the thread's name), also on my own replies.
export function listLobby(pinValue, limit = 1000) {
  const all = list(pinValue, limit)
  for (const t of listLobbyThreads(pinValue)) {
    for (const m of list(pinValue, limit, t.pubKeyHex)) all.push({ ...m, pubKeyHex: m.pubKeyHex || t.pubKeyHex })
  }
  return all.sort((a, b) => a.timestamp - b.timestamp).slice(-limit)
}

// True when anything was ever kept under this PIN value: the history of a PIN that was
// revoked, expired or used up stays on disk, as in the apps, and so does a rotated PIN's under
// its old value.
export function hasHistory(pinValue) {
  if (historyOff() || typeof pinValue !== 'string' || !pinValue) return false
  return fs.existsSync(dirForPin(pinValue))
}

export function getLatest(pinValue, pubKeyHex = null) {
  const msgs = list(pinValue, 1, pubKeyHex)
  return msgs[msgs.length - 1] || null
}

export function countUnread(pinValue, pubKeyHex = null) {
  return list(pinValue, 1000, pubKeyHex).filter(m => !m.isMine).length
}
