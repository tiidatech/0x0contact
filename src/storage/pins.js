import { randomUUID } from 'crypto'
import { hashPin } from '../core/pin.js'
import { dataPath, readList, withFileLock, writePrivateAtomic } from './home.js'
import { ensureHistoryMigrated } from './history-migration.js'

const FILE = dataPath('pins.json')

// A damaged pins.json throws (ZX0_DAMAGED_FILE) instead of reading as no PINs: the next change
// would otherwise write over every PIN that was in it.
export function loadAll() {
  return readList(FILE)
}

export function saveAll(pins) {
  writePrivateAtomic(FILE, JSON.stringify(pins, null, 2))
}

// Read, change and write back under one lock (see withFileLock).
function change(fn) {
  return withFileLock(FILE, () => {
    const pins = loadAll()
    const result = fn(pins)
    saveAll(pins)
    return result
  })
}

export function create({ value, label = '', expiry = 'none', expiresAt = null, type = 'direct' }) {
  ensureHistoryMigrated() // needs the PINs as they were when the old history was written
  const pin = {
    id: randomUUID(),
    value,
    valueHash: hashPin(value),
    label,
    expiry,
    expiresAt,
    type,   // 'direct' | 'lobby'
    createdAt: Date.now(),
    isActive: true
  }
  change(pins => pins.push(pin))
  return pin
}

export function findByValue(value) {
  return loadAll().find(p => p.value === value && isActive(p)) || null
}

export function findById(id) {
  return loadAll().find(p => p.id === id) || null
}

export function update(id, changes) {
  return change(pins => {
    const idx = pins.findIndex(p => p.id === id)
    if (idx === -1) return null
    pins[idx] = { ...pins[idx], ...changes }
    return pins[idx]
  })
}

export function rotate(id, newValue) {
  ensureHistoryMigrated()
  return update(id, { value: newValue, valueHash: hashPin(newValue) })
}

export function revoke(id) {
  return update(id, { isActive: false })
}

// Every active PIN off in one write (renew), so that a failure leaves them all as they were.
export function revokeAll() {
  const now = Date.now()
  return change(pins => {
    const revoked = pins.filter(p => isActive(p, now))
    for (const p of revoked) p.isActive = false
    return revoked
  })
}

export function isActive(pin, now = Date.now()) {
  if (!pin?.isActive) return false
  return pin.expiresAt === null || pin.expiresAt === undefined || pin.expiresAt > now
}

export function isCurrentActive(pin) {
  const current = loadAll().find(candidate => candidate.id === pin?.id)
  return !!current && current.valueHash === pin.valueHash && isActive(current)
}

export function getActive() {
  const now = Date.now()
  return loadAll().filter(p => isActive(p, now))
}
