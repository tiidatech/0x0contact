import fs from 'fs'
import path from 'path'
import os from 'os'

// Pinned peer keys and consent per channel (trust on first use).
// channelId is the channel topic in hex; public PIN requesters get `${topic}:${key}`.
// Several processes (web UI, MCP) can share this file, so every decision reads it
// fresh from disk; this only runs once per connection, not per message.
const FILE = path.join(os.homedir(), '.0x0', 'trust.json')

export const CONSENT = Object.freeze({ allowed: 'allowed', unknown: 'unknown', denied: 'denied' })

// A corrupt file throws rather than resetting: an empty store would pin whoever connects next.
function readDisk() {
  if (!fs.existsSync(FILE)) return {}
  const records = JSON.parse(fs.readFileSync(FILE, 'utf8'))
  if (!records || typeof records !== 'object' || Array.isArray(records)) throw new Error(`invalid trust store: ${FILE}`)
  return records
}

function writeDisk(records) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true, mode: 0o700 })
  fs.writeFileSync(FILE, JSON.stringify(records, null, 2), { mode: 0o600 })
}

// Returns { consent, keyChanged } for a peer key on a channel, pinning the key
// with `firstConsent` only when the channel has no record on disk yet.
export function check(channelId, key, firstConsent) {
  const records = readDisk()
  const record = records[channelId]
  if (!record) {
    records[channelId] = { key, consent: firstConsent, pinnedAt: Date.now() }
    writeDisk(records)
    return { consent: firstConsent, keyChanged: false }
  }
  if (record.key !== key) return { consent: CONSENT.unknown, keyChanged: true }
  return { consent: record.consent, keyChanged: false }
}

// Pins `key` on the channel with the given consent (re-pinning after a key change).
export function set(channelId, key, consent) {
  const records = readDisk()
  records[channelId] = { key, consent, pinnedAt: Date.now() }
  writeDisk(records)
}
