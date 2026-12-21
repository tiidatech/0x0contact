import fs from 'fs'
import { damagedFileError, dataPath, withFileLock, writePrivateAtomic } from './home.js'

// Pinned peer keys and consent per channel (trust on first use; docs/adr/0012).
// channelId is the channel topic in hex; public PIN requesters get `${topic}:${key}`.
// A record is { key, consent, pinnedAt, how?, rejected?: { key, at, proven? }, denied?: [key, …] }:
// `how` the device was let in: 'proof' (it proved it knows a long PIN), 'tofu-short' (the first on
// a short PIN, directly: unverified), 'owner' (the user allowed it); none on records from before.
// `rejected` is the other device that was turned away and waits for a decision ({ key, at,
// proven? }: the latest, see check for which one keeps the place),
// `denied` are devices the user decided to keep out. A record without `key` has no known device yet.
// Several processes of one home (listen, mcp, web next to send, chat, pipe, approve) share this
// file, so every change reads it fresh and writes it back in one transaction under the file's
// lock (withFileLock): two of them never both pin a different first device on one channel, and
// none writes over a change another made meanwhile. Anything that goes wrong in there (a damaged
// file, a lock that never comes free, a failed write) throws, and every caller takes a throw as
// "not let in". This only runs once per connection, not per message.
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

// Renamed into place, so a process reading without the lock never sees a half-written file.
function writeDisk(records) {
  writePrivateAtomic(FILE, JSON.stringify(records, null, 2))
}

// Read, change and write back as one transaction under the lock. Never nested: the lock is not
// reentrant, so the functions below that need another's change call its unlocked inner part.
const transaction = fn => withFileLock(FILE, () => fn(readDisk()))

// Returns { consent, keyChanged } for a peer key on a channel, pinning the key
// with `firstConsent` only when the channel has no record on disk yet. Another key than the
// pinned one is remembered as waiting for a decision, unless it was denied. With `pin: false`
// a first device waits too; `how` is kept with a first device that is pinned. Returns also the
// `how` of the device let in, and `first` (no device known yet) for one that waits.
// `proven`: the device proved that it knows a long PIN. Among devices that wait, one that did
// keeps the place against one that did not, and one that did not keeps it for WAITING_HOLD_MS
// against another that did not (`held: true` then: this key was not remembered). So someone who
// only has the address and keeps coming with new keys cannot push out the person's new device,
// and does not cause a write to disk each time.
export function check(channelId, key, firstConsent, { pin = true, how, proven = false } = {}) {
  return transaction(records => checkIn(records, channelId, key, firstConsent, pin, how, proven))
}

// How long a waiting device that did not prove the PIN keeps the place against another such one.
// As long as a device turned away is banned (peer-gate.js), so one that tries again gets in line.
export const WAITING_HOLD_MS = testMs('ZX0_TEST_WAITING_HOLD_MS') ?? 60_000

function testMs(name) {
  const value = process.env[name]
  return value !== undefined && value !== '' && Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : null
}

function checkIn(records, channelId, key, firstConsent, pin, how, proven) {
  const record = records[channelId] ?? {}
  if (!record.key && pin && !record.denied?.includes(key)) {
    records[channelId] = { key, consent: firstConsent, pinnedAt: Date.now(), ...(how ? { how } : {}), ...(record.denied ? { denied: record.denied } : {}) }
    writeDisk(records)
    return { consent: firstConsent, keyChanged: false, ...(how ? { how } : {}) }
  }
  if (record.key === key) {
    // The known device is here, so nothing has changed after all.
    let changed = false
    if (record.rejected && record.consent === CONSENT.allowed) {
      delete record.rejected
      changed = true
    }
    // Pinned before devices proved the PIN (1.9.5 and older), and proving it now: from now on it
    // counts as proved. A device the owner allowed stays 'owner'.
    if (how === 'proof' && !record.how) {
      record.how = 'proof'
      changed = true
    }
    if (changed) writeDisk(records)
    return { consent: record.consent, keyChanged: false, ...(record.how ? { how: record.how } : {}) }
  }
  if (record.denied?.includes(key)) return { consent: CONSENT.denied, keyChanged: true }
  const first = !record.key
  const result = { consent: CONSENT.unknown, keyChanged: true, ...(first ? { first } : {}) }
  const held = record.rejected
  const now = Date.now()
  const recent = held && Number.isFinite(held.at) && now - held.at >= 0 && now - held.at < WAITING_HOLD_MS
  if (held?.key === key) {
    // The same device again: written only when there is something new to keep.
    if ((proven && !held.proven) || !recent) {
      record.rejected = { key, at: now, ...(proven || held.proven ? { proven: true } : {}) }
      writeDisk(records)
    }
    return result
  }
  if (held && !proven && (held.proven || recent)) return { ...result, held: true }
  record.rejected = { key, at: now, ...(proven ? { proven: true } : {}) }
  records[channelId] = record
  writeDisk(records)
  return result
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
// pinned one (with how: 'owner'). Denied: it stays out for good and the pinned one is untouched.
export function decide(channelId, key, consent) {
  return transaction(records => decideIn(records, channelId, key, consent))
}

function decideIn(records, channelId, key, consent) {
  const record = records[channelId]
  if (!key || record?.rejected?.key !== key) return false
  if (consent === CONSENT.allowed) {
    const denied = record.consent === CONSENT.denied ? withDenied(record, record.key) : record.denied
    records[channelId] = { key, consent, pinnedAt: Date.now(), how: 'owner', ...(denied ? { denied } : {}) }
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
  try {
    transaction(records => {
      if (!(channelId in records)) return
      delete records[channelId]
      writeDisk(records)
    })
  } catch (error) {
    if (error?.code !== 'ZX0_DAMAGED_FILE') throw error // unreadable: nobody is trusted anyway
  }
}

// Changes the consent of the pinned device, only if `key` is still the pinned one: another
// process may have let a new device in meanwhile.
export function setPinned(channelId, key, consent) {
  return transaction(records => {
    if (records[channelId]?.key !== key) return false
    setIn(records, channelId, key, consent)
    return true
  })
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
  transaction(records => setIn(records, channelId, key, consent))
}

function setIn(records, channelId, key, consent) {
  records[channelId] = { ...records[channelId], key, consent, pinnedAt: Date.now() }
  writeDisk(records)
}
