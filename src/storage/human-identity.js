import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  HUMAN_IDENTITY_FILE,
  assertValidHumanIdentity,
  createHumanIdentityRecord,
  humanIdentityAnchorMatches,
  humanIdentityAnchorMismatchError,
  humanIdentityBusyError
} from '../core/human-identity.js'
import { ensureIdentityAnchor, loadIdentityAnchor } from '../core/identity-anchor.js'

const DEFAULT_DIRECTORY = path.join(os.homedir(), '.0x0')
const LOCK_FILE = 'human-identity.lock'
const LEGACY_NUMBER_RE = /^0x0-\d{3}-\d{4}-\d{4}$/

function assertLegacyIdentity(legacyIdentity) {
  if (!legacyIdentity || typeof legacyIdentity !== 'object' || Array.isArray(legacyIdentity) ||
      typeof legacyIdentity.number !== 'string' || !LEGACY_NUMBER_RE.test(legacyIdentity.number)) {
    const error = new Error('invalid legacy identity for migration')
    error.code = 'INVALID_LEGACY_IDENTITY'
    throw error
  }
  return legacyIdentity
}

function loadLegacyIdentity(directory) {
  const file = path.join(directory, 'identity.json')
  if (!fs.existsSync(file)) return null
  try {
    return assertLegacyIdentity(JSON.parse(fs.readFileSync(file, 'utf8')))
  } catch (error) {
    if (error?.code === 'INVALID_LEGACY_IDENTITY') throw error
    const invalid = new Error(`invalid legacy identity for migration: ${file}`)
    invalid.code = 'INVALID_LEGACY_IDENTITY'
    invalid.cause = error
    throw invalid
  }
}

function missingLegacyIdentityError() {
  const error = new Error('human identity has no legacy source')
  error.code = 'INVALID_LEGACY_IDENTITY'
  return error
}

function humanIdentityPath(directory) {
  return path.join(directory, HUMAN_IDENTITY_FILE)
}

function parseHumanIdentity(file) {
  let record
  try {
    record = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    const invalid = new Error(`invalid human identity: ${file}`)
    invalid.code = 'INVALID_HUMAN_IDENTITY'
    invalid.cause = error
    throw invalid
  }
  return assertValidHumanIdentity(record, file)
}

export function loadHumanIdentity(directory = DEFAULT_DIRECTORY) {
  const file = humanIdentityPath(directory)
  if (!fs.existsSync(file)) return null
  return parseHumanIdentity(file)
}

function migrationReport(status, check, action) {
  return { status, check, action }
}

export function dryRunHumanIdentityMigration(
  directory = DEFAULT_DIRECTORY
) {
  const sidecar = loadHumanIdentity(directory)
  const legacyIdentity = loadLegacyIdentity(directory)
  const anchor = loadIdentityAnchor(directory)
  if (!legacyIdentity) {
    if (sidecar) throw missingLegacyIdentityError()
    return migrationReport('not-initialized', 'legacy-identity', 'none')
  }
  assertLegacyIdentity(legacyIdentity)

  if (sidecar) {
    if (!anchor) {
      throw humanIdentityAnchorMismatchError(humanIdentityPath(directory))
    }
    if (!humanIdentityAnchorMatches(sidecar, anchor)) {
      throw humanIdentityAnchorMismatchError(humanIdentityPath(directory))
    }
    return migrationReport('bound', 'human-identity', 'unchanged')
  }

  if (!anchor) return migrationReport('ready', 'human-identity', 'would-create')
  createHumanIdentityRecord(anchor)
  return migrationReport('ready', 'human-identity', 'would-create')
}

function writeHumanIdentity(file, record, anchorId) {
  const lockFile = path.join(path.dirname(file), LOCK_FILE)
  const tempFile = `${file}.${anchorId}.tmp`
  let lockFd = null
  let lockOwned = false
  let tempCreated = false

  try {
    try {
      lockFd = fs.openSync(lockFile, 'wx', 0o600)
      lockOwned = true
    } catch (error) {
      if (error?.code === 'EEXIST') {
        const winner = loadHumanIdentity(path.dirname(file))
        if (winner) return { record: winner, created: false }
        throw humanIdentityBusyError(file)
      }
      throw error
    }

    const winner = loadHumanIdentity(path.dirname(file))
    if (winner) return { record: winner, created: false }

    const payload = JSON.stringify(record, null, 2) + '\n'
    const tempFd = fs.openSync(tempFile, 'wx', 0o600)
    tempCreated = true
    try {
      fs.writeFileSync(tempFd, payload, 'utf8')
    } finally {
      fs.closeSync(tempFd)
    }
    fs.renameSync(tempFile, file)
    tempCreated = false
    return { record, created: true }
  } finally {
    if (tempCreated && fs.existsSync(tempFile)) fs.unlinkSync(tempFile)
    if (lockOwned) {
      if (lockFd !== null) fs.closeSync(lockFd)
      if (fs.existsSync(lockFile)) fs.unlinkSync(lockFile)
    }
  }
}

export function ensureHumanIdentity(
  directory = DEFAULT_DIRECTORY,
  anchor,
  { boundAt = Date.now() } = {}
) {
  const file = humanIdentityPath(directory)
  const existing = loadHumanIdentity(directory)
  if (existing) {
    if (!humanIdentityAnchorMatches(existing, anchor)) {
      throw humanIdentityAnchorMismatchError(file)
    }
    return { record: existing, created: false }
  }

  if (!anchor) throw humanIdentityAnchorMismatchError(file)
  const record = createHumanIdentityRecord(anchor, boundAt)
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  const result = writeHumanIdentity(file, record, anchor.canonicalId)
  if (!humanIdentityAnchorMatches(result.record, anchor)) {
    throw humanIdentityAnchorMismatchError(file)
  }
  return result
}

export function applyHumanIdentityMigration(
  directory = DEFAULT_DIRECTORY,
  { now = Date.now } = {}
) {
  const existing = loadHumanIdentity(directory)
  const legacyIdentity = loadLegacyIdentity(directory)
  if (!legacyIdentity) {
    if (existing) throw missingLegacyIdentityError()
    return migrationReport('not-initialized', 'legacy-identity', 'none')
  }
  assertLegacyIdentity(legacyIdentity)
  const boundAt = now()
  if (!Number.isSafeInteger(boundAt) || boundAt < 0) {
    const error = new Error('invalid human identity timestamp')
    error.code = 'INVALID_HUMAN_IDENTITY'
    throw error
  }

  let anchor = loadIdentityAnchor(directory)
  if (existing && !anchor) throw humanIdentityAnchorMismatchError(humanIdentityPath(directory))
  if (!anchor) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    anchor = ensureIdentityAnchor(directory, {
      createdAt: legacyIdentity.createdAt,
      now: () => boundAt
    })
  }

  if (existing && !humanIdentityAnchorMatches(existing, anchor)) {
    throw humanIdentityAnchorMismatchError(humanIdentityPath(directory))
  }

  const result = ensureHumanIdentity(directory, anchor, { boundAt })
  return migrationReport('bound', 'human-identity', result.created ? 'created' : 'unchanged')
}

export { DEFAULT_DIRECTORY, LOCK_FILE, humanIdentityPath }
