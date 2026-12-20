import { randomUUID } from 'crypto'
import { dataPath, readList, withFileLock, writePrivateAtomic } from './home.js'
import { ensureHistoryMigrated } from './history-migration.js'

const FILE = dataPath('contacts.json')

// A damaged contacts.json throws (ZX0_DAMAGED_FILE) instead of reading as no contacts: the next
// change would otherwise write over every contact that was in it.
export function loadAll() {
  return readList(FILE)
}

function saveAll(contacts) {
  writePrivateAtomic(FILE, JSON.stringify(contacts, null, 2))
}

// Read, change and write back under one lock (see withFileLock). fn returns [result, changed].
function change(fn) {
  return withFileLock(FILE, () => {
    const contacts = loadAll()
    const [result, changed] = fn(contacts)
    if (changed) saveAll(contacts)
    return result
  })
}

export function create({ theirNumber, theirPin, label = '', peerPublicKey = null }) {
  ensureHistoryMigrated()
  return change(contacts => {
    const existing = contacts.find(c => c.theirNumber === theirNumber && c.theirPin === theirPin)
    if (existing) {
      if (peerPublicKey && !existing.peerPublicKey) {
        existing.peerPublicKey = peerPublicKey
        return [existing, true]
      }
      return [existing, false]
    }
    const contact = {
      id: randomUUID(),
      theirNumber,
      theirPin,
      label,
      peerPublicKey,
      createdAt: Date.now()
    }
    contacts.push(contact)
    return [contact, true]
  })
}

// Ids are matched exactly everywhere; short ids exist only in the CLI command layer.
export function findById(id) {
  return loadAll().find(c => c.id === id) || null
}

export function findByPublicKey(hexStr) {
  return loadAll().find(c => c.peerPublicKey === hexStr) || null
}

function update(id, changes) {
  return change(contacts => {
    const idx = contacts.findIndex(c => c.id === id)
    if (idx === -1) return [null, false]
    Object.assign(contacts[idx], changes)
    return [contacts[idx], true]
  })
}

export function updateLabel(id, label) {
  return update(id, { label })
}

export function updatePublicKey(id, hexStr) {
  return update(id, { peerPublicKey: hexStr })
}

// Whether the link they last gave carries the public relays mark (core/uri.js).
export function updateRelays(id, theirRelays) {
  return update(id, { theirRelays })
}

export function updatePin(id, theirPin) {
  ensureHistoryMigrated() // old history is found by the old PIN
  return update(id, { theirPin })
}

export function remove(id) {
  ensureHistoryMigrated()
  change(contacts => {
    const idx = contacts.findIndex(c => c.id === id)
    if (idx !== -1) contacts.splice(idx, 1)
    return [undefined, idx !== -1]
  })
}
