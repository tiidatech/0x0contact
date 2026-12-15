// Migration reports are local operational output. Every report shape is
// explicitly allow-listed so storage records and sensitive values cannot leak.

export const MIGRATION_REPORT_SCHEMA_VERSION = 1

export const MIGRATION_ERROR_CODES = Object.freeze([
  'MIGRATION_FAILED',
  'MIGRATION_APPLY_NOT_AVAILABLE',
  'INVALID_LEGACY_IDENTITY',
  'INVALID_IDENTITY_ANCHOR',
  'IDENTITY_ANCHOR_BUSY',
  'INVALID_HUMAN_IDENTITY',
  'HUMAN_IDENTITY_ANCHOR_MISMATCH',
  'HUMAN_IDENTITY_BUSY',
  'HUMAN_IDENTITY_WRITE_STALLED'
])

const MIGRATION_ERROR_CODE_SET = new Set(MIGRATION_ERROR_CODES)

export const HUMAN_IDENTITY_REPORT_KEYS = Object.freeze([
  'schemaVersion',
  'kind',
  'migration',
  'mode',
  'featureEnabled',
  'status',
  'check',
  'action',
  'errorCode'
])

export const LEGACY_PREFLIGHT_REPORT_KEYS = Object.freeze([
  'schemaVersion',
  'kind',
  'migration',
  'mode',
  'featureEnabled',
  'status',
  'identityState',
  'contactsTotal',
  'contactsWithRoute',
  'contactsUnknownSender',
  'contactsMalformed',
  'contactDuplicates',
  'pinsTotal',
  'activeDirectPins',
  'activeLobbyPins',
  'pinsMalformed',
  'directConversationLogs',
  'requestThreadLogs',
  'orphanTopicDirectories',
  'messageRecords',
  'malformedMessageRecords',
  'queueRecords',
  'malformedQueueRecords',
  'malformedFiles',
  'blockingIssues',
  'errorCode'
])

export const PREFLIGHT_BLOCKING_ISSUES = Object.freeze([
  'apply-not-available',
  'identity-unbound',
  'unknown-sender',
  'duplicate-contact',
  'malformed-record',
  'orphan-topic-directory',
  'resource-limit'
])

export const PREFLIGHT_MALFORMED_FILES = Object.freeze([
  'identity',
  'identity-anchor',
  'human-identity',
  'contacts',
  'pins',
  'messages',
  'message-log',
  'queue',
  'storage'
])

const PREFLIGHT_STATUS = new Set(['not-initialized', 'ready', 'blocked'])
const PREFLIGHT_IDENTITY_STATES = new Set(['not-initialized', 'unbound', 'bound', 'invalid'])
const PREFLIGHT_BLOCKING_ISSUE_SET = new Set(PREFLIGHT_BLOCKING_ISSUES)
const PREFLIGHT_MALFORMED_FILE_SET = new Set(PREFLIGHT_MALFORMED_FILES)

export function safeMigrationErrorCode(value) {
  return typeof value === 'string' && MIGRATION_ERROR_CODE_SET.has(value)
    ? value
    : 'MIGRATION_FAILED'
}

function addOptionalErrorCode(target, errorCode) {
  if (errorCode) target.errorCode = safeMigrationErrorCode(errorCode)
}

export function buildHumanIdentityMigrationReport(fields = {}, { apply = false } = {}) {
  const report = {
    schemaVersion: MIGRATION_REPORT_SCHEMA_VERSION,
    kind: 'human-identity-migration-report',
    migration: 'human_identity_local_v1',
    mode: apply === true ? 'apply' : 'dry-run',
    featureEnabled: fields.featureEnabled === true,
    status: fields.status,
    check: fields.check,
    action: fields.action
  }
  addOptionalErrorCode(report, fields.errorCode)
  return report
}

function numberOrZero(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0
}

function safeStringArray(value, allowed) {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter(item => typeof item === 'string' && allowed.has(item)))].sort()
}

export function buildLegacyMigrationPreflightReport(fields = {}) {
  const report = {
    schemaVersion: MIGRATION_REPORT_SCHEMA_VERSION,
    kind: 'legacy-migration-preflight-report',
    migration: 'legacy_contact_inventory_v1',
    mode: 'dry-run',
    featureEnabled: fields.featureEnabled === true,
    status: PREFLIGHT_STATUS.has(fields.status) ? fields.status : 'blocked',
    identityState: PREFLIGHT_IDENTITY_STATES.has(fields.identityState)
      ? fields.identityState
      : 'invalid',
    contactsTotal: numberOrZero(fields.contactsTotal),
    contactsWithRoute: numberOrZero(fields.contactsWithRoute),
    contactsUnknownSender: numberOrZero(fields.contactsUnknownSender),
    contactsMalformed: numberOrZero(fields.contactsMalformed),
    contactDuplicates: numberOrZero(fields.contactDuplicates),
    pinsTotal: numberOrZero(fields.pinsTotal),
    activeDirectPins: numberOrZero(fields.activeDirectPins),
    activeLobbyPins: numberOrZero(fields.activeLobbyPins),
    pinsMalformed: numberOrZero(fields.pinsMalformed),
    directConversationLogs: numberOrZero(fields.directConversationLogs),
    requestThreadLogs: numberOrZero(fields.requestThreadLogs),
    orphanTopicDirectories: numberOrZero(fields.orphanTopicDirectories),
    messageRecords: numberOrZero(fields.messageRecords),
    malformedMessageRecords: numberOrZero(fields.malformedMessageRecords),
    queueRecords: numberOrZero(fields.queueRecords),
    malformedQueueRecords: numberOrZero(fields.malformedQueueRecords),
    malformedFiles: safeStringArray(fields.malformedFiles, PREFLIGHT_MALFORMED_FILE_SET),
    blockingIssues: safeStringArray(fields.blockingIssues, PREFLIGHT_BLOCKING_ISSUE_SET)
  }
  addOptionalErrorCode(report, fields.errorCode)
  return report
}
