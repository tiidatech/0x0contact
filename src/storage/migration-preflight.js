import fs from 'node:fs'
import path from 'node:path'
import { contactDirName } from '../core/contact-history.js'
import { hashPin } from '../core/pin.js'
import { isValidIdentityAnchor } from '../core/identity-anchor.js'
import {
  humanIdentityAnchorMatches,
  isValidHumanIdentity
} from '../core/human-identity.js'
import { buildLegacyMigrationPreflightReport } from '../core/migration-report.js'
import { DATA_DIR } from './home.js'
import {
  MAX_PREFLIGHT_DIRECTORY_ENTRIES,
  MAX_PREFLIGHT_JSON_BYTES,
  MAX_PREFLIGHT_JSONL_BYTES,
  MAX_PREFLIGHT_JSONL_RECORDS,
  MAX_PREFLIGHT_JSON_RECORDS,
  MAX_PREFLIGHT_LINE_CHARACTERS
} from '../core/migration-preflight-limits.js'

const DEFAULT_DIRECTORY = DATA_DIR
const NUMBER_RE = /^0x0-\d{3}-\d{4}-\d{4}$/
const PIN_RE = /^[0-9a-f]{4,16}$/
const HEX_RE = /^[0-9a-f]+$/
const TOPIC_RE = /^[0-9a-f]{64}$/
const THREAD_RE = /^[0-9a-f]{16}$/

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isSafeTimestamp(value) {
  return Number.isSafeInteger(value) && value >= 0
}

function entryKind(file) {
  try {
    const stat = fs.lstatSync(file)
    if (stat.isSymbolicLink()) return 'symlink'
    if (stat.isFile()) return 'file'
    if (stat.isDirectory()) return 'directory'
    return 'other'
  } catch (error) {
    return error?.code === 'ENOENT' ? 'missing' : 'error'
  }
}

function markMalformed(state, source) {
  state.malformedFiles.add(source)
  state.issues.add('malformed-record')
}

function markResourceLimit(state, source) {
  state.malformedFiles.add(source)
  state.issues.add('resource-limit')
}

function readDirectoryBounded(directory, state, source) {
  let handle = null
  try {
    handle = fs.opendirSync(directory)
    const entries = []
    while (true) {
      const entry = handle.readSync()
      if (!entry) return entries
      if (entries.length >= MAX_PREFLIGHT_DIRECTORY_ENTRIES) {
        markResourceLimit(state, source)
        return null
      }
      entries.push(entry)
    }
  } catch {
    markMalformed(state, source)
    return null
  } finally {
    if (handle) {
      try { handle.closeSync() } catch { markMalformed(state, source) }
    }
  }
}

function readBoundedFile(file, state, source, maxBytes) {
  let descriptor = null
  try {
    const before = fs.lstatSync(file)
    if (before.isSymbolicLink() || !before.isFile()) {
      markMalformed(state, source)
      return null
    }
    descriptor = fs.openSync(file, 'r')
    const opened = fs.fstatSync(descriptor)
    if (!opened.isFile()) {
      markMalformed(state, source)
      return null
    }
    if (opened.size > maxBytes) {
      markResourceLimit(state, source)
      return null
    }
    if (Number.isSafeInteger(before.ino) && Number.isSafeInteger(opened.ino) &&
        (before.ino !== opened.ino || before.dev !== opened.dev)) {
      markMalformed(state, source)
      return null
    }

    const buffer = Buffer.alloc(opened.size)
    let offset = 0
    while (offset < buffer.length) {
      const read = fs.readSync(descriptor, buffer, offset, buffer.length - offset, offset)
      if (!read) break
      offset += read
    }
    return buffer.subarray(0, offset).toString('utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    markMalformed(state, source)
    return null
  } finally {
    if (descriptor !== null) {
      try { fs.closeSync(descriptor) } catch { markMalformed(state, source) }
    }
  }
}

function readJson(file, state, source) {
  const text = readBoundedFile(file, state, source, MAX_PREFLIGHT_JSON_BYTES)
  if (text === undefined) return { exists: false, value: null }
  if (text === null) return { exists: true, value: null, malformed: true }
  try {
    return { exists: true, value: JSON.parse(text) }
  } catch {
    markMalformed(state, source)
    return { exists: true, value: null, malformed: true }
  }
}

function readJsonLines(file, state, source, validate) {
  const text = readBoundedFile(file, state, source, MAX_PREFLIGHT_JSONL_BYTES)
  if (text === undefined) return { exists: false, valid: 0, malformed: 0 }
  if (text === null) return { exists: true, valid: 0, malformed: 0, malformedFile: true }

  let valid = 0
  let malformed = 0
  let records = 0
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    records++
    if (records > MAX_PREFLIGHT_JSONL_RECORDS || line.length > MAX_PREFLIGHT_LINE_CHARACTERS) {
      markResourceLimit(state, source)
      break
    }
    try {
      const value = JSON.parse(line)
      if (!validate(value)) throw new Error('invalid record')
      valid++
    } catch {
      malformed++
    }
  }
  if (malformed > 0) {
    markMalformed(state, source)
  }
  return { exists: true, valid, malformed }
}

function validLegacyIdentity(value) {
  return isPlainObject(value) &&
    typeof value.number === 'string' && NUMBER_RE.test(value.number) &&
    (value.createdAt === undefined || isSafeTimestamp(value.createdAt)) &&
    (value.renewedAt === undefined || isSafeTimestamp(value.renewedAt))
}

function validContact(value) {
  return isPlainObject(value) &&
    typeof value.id === 'string' && value.id.length > 0 && value.id.length <= 128 &&
    typeof value.theirNumber === 'string' && NUMBER_RE.test(value.theirNumber) &&
    typeof value.theirPin === 'string' && PIN_RE.test(value.theirPin) &&
    (value.label === undefined || typeof value.label === 'string') &&
    (value.peerPublicKey === undefined || value.peerPublicKey === null ||
      (typeof value.peerPublicKey === 'string' && /^[0-9a-f]{64}$/.test(value.peerPublicKey))) &&
    (value.createdAt === undefined || isSafeTimestamp(value.createdAt))
}

function contactIsUnknownSender(value) {
  return isPlainObject(value) &&
    typeof value.id === 'string' && value.id.length > 0 && value.id.length <= 128 &&
    value.theirNumber === 'unknown' &&
    typeof value.theirPin === 'string' && PIN_RE.test(value.theirPin) &&
    typeof value.peerPublicKey === 'string' && /^[0-9a-f]{64}$/.test(value.peerPublicKey) &&
    (value.label === undefined || typeof value.label === 'string') &&
    (value.createdAt === undefined || isSafeTimestamp(value.createdAt))
}

function validPin(value) {
  return isPlainObject(value) &&
    typeof value.id === 'string' && value.id.length > 0 && value.id.length <= 128 &&
    typeof value.value === 'string' && PIN_RE.test(value.value) &&
    typeof value.valueHash === 'string' && TOPIC_RE.test(value.valueHash) &&
    value.valueHash === hashPin(value.value) &&
    typeof value.label === 'string' &&
    typeof value.expiry === 'string' &&
    (value.expiresAt === null || isSafeTimestamp(value.expiresAt)) &&
    (value.type === 'direct' || value.type === 'lobby' || value.type === 'once') &&
    isSafeTimestamp(value.createdAt) &&
    typeof value.isActive === 'boolean'
}

function validMessage(value) {
  return isPlainObject(value) &&
    typeof value.id === 'string' && value.id.length > 0 && value.id.length <= 128 &&
    typeof value.from === 'string' && value.from.length <= 100 &&
    isSafeTimestamp(value.timestamp) &&
    typeof value.isMine === 'boolean' &&
    (value.content === undefined || (typeof value.content === 'string' && value.content.length <= 65536)) &&
    (value.pubKeyHex === undefined ||
      (typeof value.pubKeyHex === 'string' && HEX_RE.test(value.pubKeyHex) && value.pubKeyHex.length >= 16 && value.pubKeyHex.length <= 128)) &&
    (value.type === undefined || typeof value.type === 'string') &&
    (value.filename === undefined || typeof value.filename === 'string') &&
    (value.mimeType === undefined || typeof value.mimeType === 'string')
}

function validQueueRecord(value) {
  if (!isPlainObject(value) || typeof value.id !== 'string' || value.id.length === 0 ||
      value.id.length > 128 ||
      (value.type !== 'pin' && value.type !== 'contact') ||
      typeof value.content !== 'string' || value.content.length > 65536 ||
      !isSafeTimestamp(value.timestamp) || !isSafeTimestamp(value.expiresAt)) {
    return false
  }
  if (value.type === 'pin') {
    return typeof value.pinId === 'string' && value.pinId.length > 0 && value.pinId.length <= 128 &&
      (value.theirNumber === undefined || value.theirNumber === null) &&
      (value.pin === undefined || value.pin === null)
  }
  return typeof value.theirNumber === 'string' && NUMBER_RE.test(value.theirNumber) &&
    typeof value.pin === 'string' && PIN_RE.test(value.pin) &&
    (value.pinId === undefined || value.pinId === null)
}

function inspectIdentity(directory, state) {
  const legacy = readJson(path.join(directory, 'identity.json'), state, 'identity')
  const anchor = readJson(path.join(directory, 'identity-anchor.json'), state, 'identity-anchor')
  const sidecar = readJson(path.join(directory, 'human-identity.json'), state, 'human-identity')

  if (!legacy.exists && !anchor.exists && !sidecar.exists) {
    return 'not-initialized'
  }

  if (legacy.malformed || (legacy.exists && !validLegacyIdentity(legacy.value))) {
    state.malformedFiles.add('identity')
    state.issues.add('malformed-record')
    return 'invalid'
  }

  if (!legacy.exists) {
    state.issues.add('malformed-record')
    return 'invalid'
  }

  if (anchor.malformed || (anchor.exists && !isValidIdentityAnchor(anchor.value))) {
    state.malformedFiles.add('identity-anchor')
    state.issues.add('malformed-record')
    return 'invalid'
  }

  if (!sidecar.exists) {
    state.issues.add('identity-unbound')
    return 'unbound'
  }
  if (sidecar.malformed || !isValidHumanIdentity(sidecar.value) || !anchor.value ||
      !humanIdentityAnchorMatches(sidecar.value, anchor.value)) {
    state.malformedFiles.add('human-identity')
    state.issues.add('malformed-record')
    return 'invalid'
  }
  return 'bound'
}

function inspectContacts(directory, state) {
  const result = readJson(path.join(directory, 'contacts.json'), state, 'contacts')
  if (!result.exists) return { total: 0, withRoute: 0, unknownSender: 0, malformed: 0, duplicates: 0, routes: [], ids: [] }
  if (!Array.isArray(result.value)) {
    state.malformedFiles.add('contacts')
    state.issues.add('malformed-record')
    return { total: 0, withRoute: 0, unknownSender: 0, malformed: 1, duplicates: 0, routes: [], ids: [] }
  }
  if (result.value.length > MAX_PREFLIGHT_JSON_RECORDS) {
    markResourceLimit(state, 'contacts')
    return { total: result.value.length, withRoute: 0, unknownSender: 0, malformed: 0, duplicates: 0, routes: [], ids: [] }
  }

  const seen = new Set()
  const routes = []
  const ids = []
  let withRoute = 0
  let unknownSender = 0
  let malformed = 0
  let duplicates = 0

  for (const contact of result.value) {
    if (validContact(contact)) {
      withRoute++
      const key = `${contact.theirNumber}\u0000${contact.theirPin}`
      if (seen.has(key) || seen.has(`id:${contact.id}`)) duplicates++
      seen.add(key)
      seen.add(`id:${contact.id}`)
      routes.push(contact.theirPin)
      ids.push(contact.id)
      continue
    }
    if (contactIsUnknownSender(contact)) {
      unknownSender++
      state.issues.add('unknown-sender')
      const key = `peer:${contact.peerPublicKey}`
      if (seen.has(key) || seen.has(`id:${contact.id}`)) duplicates++
      seen.add(key)
      seen.add(`id:${contact.id}`)
      routes.push(contact.theirPin)
      ids.push(contact.id)
      continue
    }
    malformed++
    state.malformedFiles.add('contacts')
    state.issues.add('malformed-record')
  }

  if (duplicates > 0) state.issues.add('duplicate-contact')
  return {
    total: result.value.length,
    withRoute,
    unknownSender,
    malformed,
    duplicates,
    routes,
    ids
  }
}

function inspectPins(directory, state, now) {
  const result = readJson(path.join(directory, 'pins.json'), state, 'pins')
  if (!result.exists) return { total: 0, direct: 0, lobby: 0, malformed: 0, values: new Set(), lobbyValues: new Set() }
  if (!Array.isArray(result.value)) {
    state.malformedFiles.add('pins')
    state.issues.add('malformed-record')
    return { total: 0, direct: 0, lobby: 0, malformed: 1, values: new Set(), lobbyValues: new Set() }
  }
  if (result.value.length > MAX_PREFLIGHT_JSON_RECORDS) {
    markResourceLimit(state, 'pins')
    return { total: result.value.length, direct: 0, lobby: 0, malformed: 0, values: new Set(), lobbyValues: new Set() }
  }

  let direct = 0
  let lobby = 0
  let malformed = 0
  const values = new Set()
  const lobbyValues = new Set()
  for (const pin of result.value) {
    if (!validPin(pin)) {
      malformed++
      state.malformedFiles.add('pins')
      state.issues.add('malformed-record')
      continue
    }
    values.add(pin.valueHash)
    if (pin.type === 'lobby') lobbyValues.add(pin.valueHash)
    const active = pin.isActive && (pin.expiresAt === undefined || pin.expiresAt === null || pin.expiresAt >= now)
    if (!active) continue
    if (pin.type === 'lobby') lobby++
    else direct++
  }
  return { total: result.value.length, direct, lobby, malformed, values, lobbyValues }
}

function inspectMessageDirectory(directory, knownTopics, lobbyTopics, state) {
  const messagesDirectory = path.join(directory, 'messages')
  const empty = () => ({
    directLogs: 0,
    requestLogs: 0,
    orphanTopics: 0,
    records: 0,
    malformedRecords: 0
  })
  const directoryKind = entryKind(messagesDirectory)
  if (directoryKind === 'missing') {
    return empty()
  }
  if (directoryKind !== 'directory') {
    state.malformedFiles.add('messages')
    state.issues.add('malformed-record')
    return empty()
  }

  const topics = readDirectoryBounded(messagesDirectory, state, 'messages')
  if (!topics) return empty()

  let directLogs = 0
  let requestLogs = 0
  let orphanTopics = 0
  let records = 0
  let malformedRecords = 0

  for (const topic of topics) {
    const topicPath = path.join(messagesDirectory, topic.name)
    if (topic.isSymbolicLink() || !topic.isDirectory()) {
      state.malformedFiles.add('messages')
      state.issues.add('malformed-record')
      continue
    }
    if (!knownTopics.has(topic.name) || !TOPIC_RE.test(topic.name)) {
      orphanTopics++
      state.issues.add('orphan-topic-directory')
    }
    const children = readDirectoryBounded(topicPath, state, 'messages')
    if (!children) continue

    for (const child of children) {
      const childPath = path.join(topicPath, child.name)
      if (child.isSymbolicLink()) {
        state.malformedFiles.add('messages')
        state.issues.add('malformed-record')
        continue
      }
      if (child.isFile()) {
        if (child.name !== 'log.jsonl') {
          state.malformedFiles.add('messages')
          state.issues.add('malformed-record')
          continue
        }
        const result = readJsonLines(childPath, state, 'message-log', validMessage)
        if (result.malformedFile) continue
        directLogs++
        records += result.valid
        malformedRecords += result.malformed
        continue
      }
      if (!child.isDirectory() || !THREAD_RE.test(child.name)) {
        state.malformedFiles.add('messages')
        state.issues.add('malformed-record')
        continue
      }

      state.issues.add('unknown-sender')
      if (!lobbyTopics.has(topic.name)) state.issues.add('malformed-record')
      const threadPath = path.join(topicPath, child.name)
      const threadEntries = readDirectoryBounded(threadPath, state, 'messages')
      if (!threadEntries) continue
      let foundLog = false
      for (const threadEntry of threadEntries) {
        const logPath = path.join(threadPath, threadEntry.name)
        if (threadEntry.isSymbolicLink() || !threadEntry.isFile() || threadEntry.name !== 'log.jsonl') {
          state.malformedFiles.add('messages')
          state.issues.add('malformed-record')
          continue
        }
        foundLog = true
        const result = readJsonLines(logPath, state, 'message-log', validMessage)
        if (result.malformedFile) continue
        requestLogs++
        records += result.valid
        malformedRecords += result.malformed
      }
      if (!foundLog) {
        state.malformedFiles.add('messages')
        state.issues.add('malformed-record')
      }
    }
  }

  return { directLogs, requestLogs, orphanTopics, records, malformedRecords }
}

// contact-messages/<contact id>/log.jsonl (ADR 0012); added to the counts of `messages`.
function inspectContactHistory(directory, contactIds, messages, state) {
  const root = path.join(directory, 'contact-messages')
  const kind = entryKind(root)
  if (kind === 'missing') return
  if (kind !== 'directory') {
    markMalformed(state, 'messages')
    return
  }
  const known = new Set(contactIds.map(contactDirName))
  for (const entry of readDirectoryBounded(root, state, 'messages') ?? []) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      markMalformed(state, 'messages')
      continue
    }
    if (!known.has(entry.name)) {
      messages.orphanTopics++
      state.issues.add('orphan-topic-directory')
    }
    for (const child of readDirectoryBounded(path.join(root, entry.name), state, 'messages') ?? []) {
      if (child.isSymbolicLink() || !child.isFile() || child.name !== 'log.jsonl') {
        markMalformed(state, 'messages')
        continue
      }
      const result = readJsonLines(path.join(root, entry.name, child.name), state, 'message-log', validMessage)
      if (result.malformedFile) continue
      messages.directLogs++
      messages.records += result.valid
      messages.malformedRecords += result.malformed
    }
  }
}

function inspectQueue(directory, state) {
  const result = readJsonLines(path.join(directory, 'queue.jsonl'), state, 'queue', validQueueRecord)
  return { records: result.valid, malformed: result.malformed }
}

export function preflightLegacyMigration(
  directory = DEFAULT_DIRECTORY,
  { now = Date.now } = {}
) {
  const directoryState = entryKind(directory)
  if (directoryState !== 'missing' && directoryState !== 'directory') {
    return buildLegacyMigrationPreflightReport({
      status: 'blocked',
      identityState: 'invalid',
      malformedFiles: ['storage'],
      blockingIssues: ['malformed-record']
    })
  }
  const state = { malformedFiles: new Set(), issues: new Set() }
  const identityState = inspectIdentity(directory, state)
  const contacts = inspectContacts(directory, state)
  const pins = inspectPins(directory, state, now())
  const knownTopics = new Set([
    ...pins.values,
    ...contacts.routes.map(pin => hashPin(pin))
  ])
  const messages = inspectMessageDirectory(directory, knownTopics, pins.lobbyValues, state)
  inspectContactHistory(directory, contacts.ids, messages, state)
  const queue = inspectQueue(directory, state)

  let status = 'ready'
  if (identityState === 'not-initialized') status = 'not-initialized'
  if (state.issues.size > 0) status = 'blocked'

  return buildLegacyMigrationPreflightReport({
    status,
    identityState,
    contactsTotal: contacts.total,
    contactsWithRoute: contacts.withRoute,
    contactsUnknownSender: contacts.unknownSender,
    contactsMalformed: contacts.malformed,
    contactDuplicates: contacts.duplicates,
    pinsTotal: pins.total,
    activeDirectPins: pins.direct,
    activeLobbyPins: pins.lobby,
    pinsMalformed: pins.malformed,
    directConversationLogs: messages.directLogs,
    requestThreadLogs: messages.requestLogs,
    orphanTopicDirectories: messages.orphanTopics,
    messageRecords: messages.records,
    malformedMessageRecords: messages.malformedRecords,
    queueRecords: queue.records,
    malformedQueueRecords: queue.malformed,
    malformedFiles: [...state.malformedFiles],
    blockingIssues: [...state.issues]
  })
}

export { validContact, validMessage, validPin, validQueueRecord }
