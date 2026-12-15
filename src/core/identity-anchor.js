import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const IDENTITY_ANCHOR_FILE = 'identity-anchor.json'
export const IDENTITY_ANCHOR_SCHEMA_VERSION = 1
const CANONICAL_ID_RE = /^[0-9a-f]{64}$/
const LOCK_FILE = 'identity-anchor.lock'

function invalidAnchorError(file, cause) {
  const error = new Error(`invalid identity anchor: ${file}`)
  error.code = 'INVALID_IDENTITY_ANCHOR'
  if (cause) error.cause = cause
  return error
}

function anchorBusyError(file) {
  const error = new Error(`identity anchor creation is already in progress: ${file}`)
  error.code = 'IDENTITY_ANCHOR_BUSY'
  return error
}

function anchorPath(directory) {
  return path.join(directory, IDENTITY_ANCHOR_FILE)
}

function isValidIdentityAnchor(anchor) {
  return !!anchor && typeof anchor === 'object' && !Array.isArray(anchor) &&
    anchor.schemaVersion === IDENTITY_ANCHOR_SCHEMA_VERSION &&
    typeof anchor.canonicalId === 'string' && CANONICAL_ID_RE.test(anchor.canonicalId) &&
    anchor.revision === 1 &&
    Number.isFinite(anchor.createdAt) &&
    Number.isFinite(anchor.anchoredAt)
}

function writeAll(fsImpl, fd, data) {
  let offset = 0
  while (offset < data.length) {
    const written = fsImpl.writeSync(fd, data, offset, data.length - offset)
    if (!written) throw new Error('identity anchor write made no progress')
    offset += written
  }
}

/**
 * Load the local anchor without creating it. Invalid anchors are fatal: callers
 * must never silently replace one with a new identity.
 */
export function loadIdentityAnchor(directory, { fsImpl = fs } = {}) {
  const file = anchorPath(directory)
  if (!fsImpl.existsSync(file)) return null

  let anchor
  try {
    anchor = JSON.parse(fsImpl.readFileSync(file, 'utf8'))
  } catch (error) {
    throw invalidAnchorError(file, error)
  }

  if (!isValidIdentityAnchor(anchor)) {
    throw invalidAnchorError(file)
  }
  return anchor
}

/**
 * Ensure exactly one v1 local anchor exists for a legacy identity. A lock and
 * same-directory rename prevent concurrent readers from seeing partial data.
 */
export function ensureIdentityAnchor(
  directory,
  { createdAt, now = () => Date.now(), randomBytes = crypto.randomBytes, fsImpl = fs } = {}
) {
  const existing = loadIdentityAnchor(directory, { fsImpl })
  if (existing) return existing

  const file = anchorPath(directory)
  const lockFile = path.join(directory, LOCK_FILE)
  const anchoredAt = now()
  const anchor = {
    schemaVersion: IDENTITY_ANCHOR_SCHEMA_VERSION,
    canonicalId: Buffer.from(randomBytes(32)).toString('hex'),
    revision: 1,
    createdAt: Number.isFinite(createdAt) ? createdAt : anchoredAt,
    anchoredAt,
  }

  if (!CANONICAL_ID_RE.test(anchor.canonicalId)) {
    throw new Error('identity anchor generator did not return 32 bytes')
  }

  const tempFile = `${file}.${anchor.canonicalId}.tmp`
  const payload = Buffer.from(JSON.stringify(anchor, null, 2) + '\n', 'utf8')
  let lockFd = null
  try {
    lockFd = fsImpl.openSync(lockFile, 'wx', 0o600)
  } catch (error) {
    if (error?.code === 'EEXIST') {
      const winner = loadIdentityAnchor(directory, { fsImpl })
      if (winner) return winner
      throw anchorBusyError(file)
    }
    throw error
  }

  try {
    const winner = loadIdentityAnchor(directory, { fsImpl })
    if (winner) return winner

    let tempFd = null
    try {
      tempFd = fsImpl.openSync(tempFile, 'wx', 0o600)
      writeAll(fsImpl, tempFd, payload)
    } finally {
      if (tempFd !== null) fsImpl.closeSync(tempFd)
    }

    fsImpl.renameSync(tempFile, file)
    return anchor
  } finally {
    if (fsImpl.existsSync(tempFile)) fsImpl.unlinkSync(tempFile)
    fsImpl.closeSync(lockFd)
    if (fsImpl.existsSync(lockFile)) fsImpl.unlinkSync(lockFile)
  }
}

export { anchorPath, isValidIdentityAnchor }
