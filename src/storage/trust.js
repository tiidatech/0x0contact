import fs from 'fs'
import path from 'path'
import { damagedFileError, dataPath } from './home.js'

// Pinned peer keys and consent per channel (trust on first use; docs/adr/0012).
// channelId is the channel topic in hex; public PIN requesters get `${topic}:${key}`.
// A record is { key, consent, pinnedAt, rejected?: { key, at }, denied?: [key, …] }:
// `rejected` is the latest other device that was turned away and waits for a decision,
// `denied` are devices the user decided to keep out. A record without `key` has no known device yet.
// Several processes (web UI, MCP) can share this file, so every decision reads it
// fresh from disk; this only runs once per connection, not per message.
const FILE = dataPath('trust.json')
const MAX_DENIED = 100

export const CONSENT = Object.freeze({ allowed: 'allowed', unknown: 'unknown', denied: 'denied' })

// A corrupt file throws rather than resetting: an empty store would pin whoever connects next.
function readDisk() {
  if (!fs.existsSync(FILE)) return {}
  let records
  try { records = JSON.parse(fs.readFileSync(FILE, 'utf8')) } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    throw damaged(error)
  }
  if (!records || typeof records !== 'object' || Array.isArray(records)) throw damaged()
  return records
}

function damaged(cause) {
  const error = damagedFileError(FILE, cause)
  error.kind = 'trust'
  return error
}

// Checked once when a command that connects starts: a damaged file trusts nobody (every check
// below throws, and each caller turns that into "not let in"), so everyone would only look
// offline. Throws ZX0_DAMAGED_FILE, which bin/c0x0.js prints as one line.
export function assertReadable() {
  readDisk()
}

// Renamed into place, so another process never reads a half-written file.
function writeDisk(records) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true, mode: 0o700 })
  const temp = `${FILE}.${process.pid}.tmp`
  fs.writeFileSync(temp, JSON.stringify(records, null, 2), { mode: 0o600 })
  fs.renameSync(temp, FILE)
}

// Returns { consent, keyChanged } for a peer key on a channel, pinning the key
// with `firstConsent` only when the channel has no record on disk yet. Another key than the
// pinned one is remembered as waiting for a decision, unless it was denied. With `pin: false`
// a first device waits too.
export function check(channelId, key, firstConsent, { pin = true } = {}) {
  const records = readDisk()
  const record = records[channelId] ?? {}
  if (!record.key && pin && !record.denied?.includes(key)) {
    records[channelId] = { key, consent: firstConsent, pinnedAt: Date.now(), ...(record.denied ? { denied: record.denied } : {}) }
    writeDisk(records)
    return { consent: firstConsent, keyChanged: false }
  }
  if (record.key === key) {
    // The known device is here, so nothing has changed after all.
    if (record.rejected && record.consent === CONSENT.allowed) {
      delete record.rejected
      writeDisk(records)
    }
    return { consent: record.consent, keyChanged: false }
  }
  if (record.denied?.includes(key)) return { consent: CONSENT.denied, keyChanged: true }
  record.rejected = { key, at: Date.now() }
  records[channelId] = record
  writeDisk(records)
  return { consent: CONSENT.unknown, keyChanged: true }
}

// The latest device turned away on a channel and not decided about yet: { key, at, first } or
// null. `first`: no device is known there yet.
export function waiting(channelId) {
  try {
    const record = readDisk()[channelId]
    return record?.rejected ? { ...record.rejected, first: !record.key } : null
  } catch {
    return null
  }
}

// Decide about the waiting device; only if `key` is exactly its key. Allowed: it replaces the
// pinned one. Denied: it stays out for good and the pinned one is untouched.
export function decide(channelId, key, consent) {
  const records = readDisk()
  const record = records[channelId]
  if (!key || record?.rejected?.key !== key) return false
  if (consent === CONSENT.allowed) {
    const denied = record.consent === CONSENT.denied ? withDenied(record, record.key) : record.denied
    records[channelId] = { key, consent, pinnedAt: Date.now(), ...(denied ? { denied } : {}) }
  } else {
    record.denied = withDenied(record, key)
    delete record.rejected
  }
  writeDisk(records)
  return true
}

const withDenied = (record, key) => [...(record.denied ?? []), key].slice(-MAX_DENIED)

// Forget a channel (its contact was removed): the next peer is pinned afresh.
export function forget(channelId) {
  let records
  try { records = readDisk() } catch { return } // unreadable: nobody is trusted anyway
  if (!(channelId in records)) return
  delete records[channelId]
  writeDisk(records)
}

// Changes the consent of the pinned device, only if `key` is still the pinned one: another
// process may have let a new device in meanwhile.
export function setPinned(channelId, key, consent) {
  if (readDisk()[channelId]?.key !== key) return false
  set(channelId, key, consent)
  return true
}

// The requesters known on a public PIN's channel: [{ key, consent }] (each has `${channelId}:${key}`).
export function requesters(channelId) {
  let records
  try { records = readDisk() } catch { return [] }
  const prefix = `${channelId}:`
  return Object.entries(records)
    .filter(([id, record]) => id.startsWith(prefix) && typeof record?.key === 'string')
    .map(([, record]) => ({ key: record.key, consent: record.consent }))
}

// Sets the consent of a public PIN requester's channel (or pins `key` there).
export function set(channelId, key, consent) {
  const records = readDisk()
  records[channelId] = { ...records[channelId], key, consent, pinnedAt: Date.now() }
  writeDisk(records)
}
