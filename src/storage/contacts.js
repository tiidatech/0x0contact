import fs from 'fs'
import path from 'path'
import { randomUUID } from 'crypto'
import { dataPath } from './home.js'
import { ensureHistoryMigrated } from './history-migration.js'

const FILE = dataPath('contacts.json')

export function loadAll() {
  if (!fs.existsSync(FILE)) return []
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')) } catch { return [] }
}

function saveAll(contacts) {
  fs.writeFileSync(FILE, JSON.stringify(contacts, null, 2), { mode: 0o600 })
}

export function create({ theirNumber, theirPin, label = '', peerPublicKey = null }) {
  ensureHistoryMigrated()
  const contacts = loadAll()
  const existing = contacts.find(c => c.theirNumber === theirNumber && c.theirPin === theirPin)
  if (existing) {
    if (peerPublicKey && !existing.peerPublicKey) {
      existing.peerPublicKey = peerPublicKey
      saveAll(contacts)
    }
    return existing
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
  saveAll(contacts)
  return contact
}

// Ids are matched exactly everywhere; short ids exist only in the CLI command layer.
export function findById(id) {
  return loadAll().find(c => c.id === id) || null
}

export function findByPublicKey(hexStr) {
  return loadAll().find(c => c.peerPublicKey === hexStr) || null
}

function update(id, changes) {
  const contacts = loadAll()
  const idx = contacts.findIndex(c => c.id === id)
  if (idx === -1) return null
  Object.assign(contacts[idx], changes)
  saveAll(contacts)
  return contacts[idx]
}

export function updateLabel(id, label) {
  return update(id, { label })
}

export function updatePublicKey(id, hexStr) {
  return update(id, { peerPublicKey: hexStr })
}

export function updatePin(id, theirPin) {
  ensureHistoryMigrated() // old history is found by the old PIN
  return update(id, { theirPin })
}

export function remove(id) {
  ensureHistoryMigrated()
  const contacts = loadAll().filter(c => c.id !== id)
  saveAll(contacts)
}
