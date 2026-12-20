import fs from 'fs'
import path from 'path'
import { ensureIdentityAnchor } from '../core/identity-anchor.js'
import { generateNumber } from '../core/identity.js'
import { DATA_DIR, ensurePrivateDir, writePrivateAtomic } from './home.js'

const DIR = DATA_DIR
const FILE = path.join(DIR, 'identity.json')
const NUMBER_RE = /^0x0-\d{3}-\d{4}-\d{4}$/

function invalidIdentityError(cause) {
  const error = new Error(`invalid legacy identity: ${FILE}`)
  error.code = 'INVALID_LEGACY_IDENTITY'
  error.path = FILE
  if (cause) error.cause = cause
  return error
}

function validateIdentity(identity) {
  if (!identity || typeof identity !== 'object' || Array.isArray(identity) ||
      typeof identity.number !== 'string' || !NUMBER_RE.test(identity.number)) {
    throw invalidIdentityError()
  }
}

function readIdentity() {
  try {
    const identity = JSON.parse(fs.readFileSync(FILE, 'utf8'))
    validateIdentity(identity)
    return identity
  } catch (error) {
    if (error?.code === 'INVALID_LEGACY_IDENTITY') throw error
    throw invalidIdentityError(error)
  }
}

const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

// Another process (two first runs at once) may be creating the anchor right now: wait for it
// rather than fail. A lock left by a process that died is still reported after the wait.
function anchor(createdAt) {
  const until = Date.now() + 3_000
  for (;;) {
    try {
      return ensureIdentityAnchor(DIR, { createdAt })
    } catch (error) {
      if (error?.code !== 'IDENTITY_ANCHOR_BUSY' || Date.now() > until) throw error
      sleep(20)
    }
  }
}

export function ensureDir() {
  ensurePrivateDir(DIR)
  ensurePrivateDir(path.join(DIR, 'messages'))
}

export function load() {
  if (!fs.existsSync(FILE)) return null
  const identity = readIdentity()
  anchor(identity.createdAt)
  return identity
}

// The identity, created with a fresh number on first use (`created` tells which). Two first runs
// at once must end with one number that both report: the file is created only if it is not
// there yet, already whole (a hard link of a finished file), and whoever comes second reads it.
export function loadOrCreate() {
  const existing = load()
  if (existing) return { identity: existing, created: false }
  const identity = { number: generateNumber(), createdAt: Date.now() }
  ensureDir()
  anchor(identity.createdAt)
  const temp = `${FILE}.${process.pid}.${Date.now()}.tmp`
  try {
    fs.writeFileSync(temp, JSON.stringify(identity, null, 2), { mode: 0o600 })
    try {
      fs.linkSync(temp, FILE)
    } catch (error) {
      if (error?.code === 'EEXIST') return { identity: load(), created: false }
      if (!['EPERM', 'ENOTSUP', 'ENOSYS', 'EXDEV'].includes(error?.code)) throw error
      // A file system without hard links: create it exclusively and write it in one go.
      try {
        fs.writeFileSync(FILE, JSON.stringify(identity, null, 2), { mode: 0o600, flag: 'wx' })
      } catch (e) {
        if (e?.code === 'EEXIST') return { identity: load(), created: false }
        throw e
      }
    }
  } finally {
    try { fs.unlinkSync(temp) } catch {}
  }
  return { identity, created: true }
}

export function getIdentityDirectory() {
  return DIR
}

// Replaces the number (renew, restore). An existing identity.json that cannot be read is never
// written over, unless `replaceDamaged` says that is the point (restore --force).
export function save(data, { replaceDamaged = false } = {}) {
  validateIdentity(data)
  ensureDir()
  if (fs.existsSync(FILE) && !replaceDamaged) readIdentity()
  // Validate an existing anchor before changing the legacy identity. A
  // malformed anchor must fail closed and can never be regenerated/overwritten.
  anchor(data?.createdAt)
  writePrivateAtomic(FILE, JSON.stringify(data, null, 2))
}
