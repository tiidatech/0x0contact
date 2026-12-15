import fs from 'fs'
import path from 'path'
import { ensureIdentityAnchor } from '../core/identity-anchor.js'
import { generateNumber } from '../core/identity.js'
import { DATA_DIR, ensurePrivateDir } from './home.js'

const DIR = DATA_DIR
const FILE = path.join(DIR, 'identity.json')
const NUMBER_RE = /^0x0-\d{3}-\d{4}-\d{4}$/

function invalidIdentityError(cause) {
  const error = new Error(`invalid legacy identity: ${FILE}`)
  error.code = 'INVALID_LEGACY_IDENTITY'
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

export function ensureDir() {
  ensurePrivateDir(DIR)
  ensurePrivateDir(path.join(DIR, 'messages'))
}

export function load() {
  if (!fs.existsSync(FILE)) return null
  const identity = readIdentity()
  ensureIdentityAnchor(DIR, { createdAt: identity.createdAt })
  return identity
}

// The identity, created with a fresh number on first use (`created` tells which).
export function loadOrCreate() {
  const existing = load()
  if (existing) return { identity: existing, created: false }
  const identity = { number: generateNumber(), createdAt: Date.now() }
  save(identity)
  return { identity, created: true }
}

export function getIdentityDirectory() {
  return DIR
}

export function save(data) {
  validateIdentity(data)
  ensureDir()
  if (fs.existsSync(FILE)) readIdentity()
  // Validate an existing anchor before changing the legacy identity. A
  // malformed anchor must fail closed and can never be regenerated/overwritten.
  ensureIdentityAnchor(DIR, { createdAt: data?.createdAt })
  fs.writeFileSync(FILE, JSON.stringify(data, null, 2), { mode: 0o600 })
}
