export const HUMAN_IDENTITY_FILE = 'human-identity.json'
export const HUMAN_IDENTITY_SCHEMA_VERSION = 1
export const HUMAN_IDENTITY_KIND = 'human-identity-local'
export const HUMAN_IDENTITY_LEGACY_SOURCE = 'identity.json'

const ANCHOR_ID_RE = /^[0-9a-f]{64}$/
const HUMAN_IDENTITY_KEYS = Object.freeze([
  'anchorId',
  'boundAt',
  'createdAt',
  'kind',
  'legacySource',
  'revision',
  'schemaVersion'
].sort())

function isSafeTimestamp(value) {
  return Number.isSafeInteger(value) && value >= 0
}

function invalidError(file, cause) {
  const error = new Error(`invalid human identity: ${file}`)
  error.code = 'INVALID_HUMAN_IDENTITY'
  if (cause) error.cause = cause
  return error
}

export function humanIdentityAnchorMismatchError(file) {
  const error = new Error(`human identity anchor mismatch: ${file}`)
  error.code = 'HUMAN_IDENTITY_ANCHOR_MISMATCH'
  return error
}

export function humanIdentityBusyError(file) {
  const error = new Error(`human identity creation is already in progress: ${file}`)
  error.code = 'HUMAN_IDENTITY_BUSY'
  return error
}

function hasExactKeys(record) {
  const keys = Object.keys(record).sort()
  return keys.length === HUMAN_IDENTITY_KEYS.length &&
    keys.every((key, index) => key === HUMAN_IDENTITY_KEYS[index])
}

export function isValidHumanIdentity(record) {
  return !!record && typeof record === 'object' && !Array.isArray(record) &&
    hasExactKeys(record) &&
    record.schemaVersion === HUMAN_IDENTITY_SCHEMA_VERSION &&
    record.kind === HUMAN_IDENTITY_KIND &&
    record.revision === 1 &&
    typeof record.anchorId === 'string' && ANCHOR_ID_RE.test(record.anchorId) &&
    record.legacySource === HUMAN_IDENTITY_LEGACY_SOURCE &&
    isSafeTimestamp(record.createdAt) &&
    isSafeTimestamp(record.boundAt)
}

export function assertValidHumanIdentity(record, file = HUMAN_IDENTITY_FILE) {
  if (!isValidHumanIdentity(record)) throw invalidError(file)
  return record
}

export function isUsableIdentityAnchor(anchor) {
  return !!anchor && typeof anchor === 'object' && !Array.isArray(anchor) &&
    anchor.schemaVersion === 1 &&
    anchor.revision === 1 &&
    typeof anchor.canonicalId === 'string' && ANCHOR_ID_RE.test(anchor.canonicalId) &&
    isSafeTimestamp(anchor.createdAt) &&
    isSafeTimestamp(anchor.anchoredAt)
}

export function createHumanIdentityRecord(anchor, boundAt = Date.now()) {
  if (!isUsableIdentityAnchor(anchor) || !isSafeTimestamp(boundAt)) {
    throw invalidError(HUMAN_IDENTITY_FILE)
  }

  return {
    schemaVersion: HUMAN_IDENTITY_SCHEMA_VERSION,
    kind: HUMAN_IDENTITY_KIND,
    revision: 1,
    anchorId: anchor.canonicalId,
    legacySource: HUMAN_IDENTITY_LEGACY_SOURCE,
    createdAt: anchor.createdAt,
    boundAt
  }
}

export function humanIdentityAnchorMatches(record, anchor) {
  return isValidHumanIdentity(record) && isUsableIdentityAnchor(anchor) &&
    record.anchorId === anchor.canonicalId &&
    record.createdAt === anchor.createdAt
}

export { ANCHOR_ID_RE, isSafeTimestamp, invalidError }
