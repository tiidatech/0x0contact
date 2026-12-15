import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import childProcess from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { ensureIdentityAnchor } from '../src/core/identity-anchor.js'
import { ensureHumanIdentity } from '../src/storage/human-identity.js'
import { hashPin } from '../src/core/pin.js'
import { LEGACY_PREFLIGHT_REPORT_KEYS } from '../src/core/migration-report.js'
import { preflightLegacyMigration } from '../src/storage/migration-preflight.js'

const CLI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BIN = path.join(CLI_DIR, 'bin', 'c0x0.js')
const root = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-preflight-'))

const identity = { number: '0x0-123-4567-8901', createdAt: 100 }
const contact = (id, pin = 'a3f9c2') => ({
  id,
  theirNumber: '0x0-999-1234-5678',
  theirPin: pin,
  label: 'private label',
  peerPublicKey: null,
  createdAt: 101
})
const pin = (value, type = 'direct') => ({
  id: `${type}-${value}`,
  value,
  valueHash: hashPin(value),
  label: 'private pin label',
  expiry: 'none',
  expiresAt: null,
  type,
  createdAt: 101,
  isActive: true
})
const message = (id, content) => ({
  id,
  from: 'peer',
  timestamp: 200,
  isMine: false,
  content
})
const queueItem = {
  id: 'queue-1',
  type: 'contact',
  pinId: null,
  theirNumber: '0x0-999-1234-5678',
  pin: 'a3f9c2',
  content: 'secret queue content',
  timestamp: 200,
  expiresAt: 9999999999999
}

function writeJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n')
}

function createBoundDirectory(name) {
  const directory = path.join(root, name)
  fs.mkdirSync(directory, { recursive: true })
  writeJson(path.join(directory, 'identity.json'), identity)
  const anchor = ensureIdentityAnchor(directory, { createdAt: 100, now: () => 110 })
  ensureHumanIdentity(directory, anchor, { boundAt: 120 })
  return directory
}

try {
  const empty = path.join(root, 'empty')
  fs.mkdirSync(empty, { recursive: true })
  const emptyBefore = fs.readdirSync(empty)
  const emptyReport = preflightLegacyMigration(empty)
  assert.deepEqual(emptyReport, {
    schemaVersion: 1,
    kind: 'legacy-migration-preflight-report',
    migration: 'legacy_contact_inventory_v1',
    mode: 'dry-run',
    featureEnabled: false,
    status: 'not-initialized',
    identityState: 'not-initialized',
    contactsTotal: 0,
    contactsWithRoute: 0,
    contactsUnknownSender: 0,
    contactsMalformed: 0,
    contactDuplicates: 0,
    pinsTotal: 0,
    activeDirectPins: 0,
    activeLobbyPins: 0,
    pinsMalformed: 0,
    directConversationLogs: 0,
    requestThreadLogs: 0,
    orphanTopicDirectories: 0,
    messageRecords: 0,
    malformedMessageRecords: 0,
    queueRecords: 0,
    malformedQueueRecords: 0,
    malformedFiles: [],
    blockingIssues: []
  })
  assert.deepEqual(fs.readdirSync(empty), emptyBefore)

  const bound = createBoundDirectory('bound')
  const boundReport = preflightLegacyMigration(bound)
  assert.equal(boundReport.identityState, 'bound')
  assert.equal(boundReport.status, 'ready')
  assert.deepEqual(Object.keys(boundReport), LEGACY_PREFLIGHT_REPORT_KEYS.filter(key => key !== 'errorCode'))

  const hundreds = createBoundDirectory('hundreds')
  writeJson(path.join(hundreds, 'contacts.json'), Array.from({ length: 300 }, (_, index) => ({
    ...contact(`contact-${index}`, (index + 4096).toString(16)),
    theirNumber: `0x0-${String(100 + index).padStart(3, '0')}-1234-5678`
  })))
  const hundredsReport = preflightLegacyMigration(hundreds)
  assert.equal(hundredsReport.contactsTotal, 300)
  assert.equal(hundredsReport.contactsWithRoute, 300)
  assert.equal(hundredsReport.contactsMalformed, 0)
  assert.equal(hundredsReport.contactDuplicates, 0)
  assert.equal(hundredsReport.status, 'ready')

  const inventory = createBoundDirectory('inventory')
  writeJson(path.join(inventory, 'contacts.json'), [contact('one'), contact('two', 'b72e11')])
  writeJson(path.join(inventory, 'pins.json'), [pin('a3f9c2'), pin('b72e11', 'lobby')])
  fs.writeFileSync(path.join(inventory, 'queue.jsonl'), JSON.stringify(queueItem) + '\n')
  const topic = path.join(inventory, 'messages', hashPin('a3f9c2'))
  const requestTopic = path.join(inventory, 'messages', hashPin('b72e11'), 'a'.repeat(16))
  const orphanTopic = path.join(inventory, 'messages', 'b'.repeat(64))
  fs.mkdirSync(topic, { recursive: true })
  fs.mkdirSync(requestTopic, { recursive: true })
  fs.mkdirSync(orphanTopic, { recursive: true })
  fs.writeFileSync(path.join(topic, 'log.jsonl'), JSON.stringify(message('m1', 'secret message')) + '\n')
  fs.writeFileSync(path.join(requestTopic, 'log.jsonl'), JSON.stringify(message('m2', 'pending secret')) + '\n')
  fs.writeFileSync(path.join(orphanTopic, 'log.jsonl'), JSON.stringify(message('m3', 'orphan secret')) + '\n')
  const protectedFiles = [
    'identity.json',
    'identity-anchor.json',
    'human-identity.json',
    'contacts.json',
    'pins.json',
    'queue.jsonl',
    path.join('messages', hashPin('a3f9c2'), 'log.jsonl'),
    path.join('messages', hashPin('b72e11'), 'a'.repeat(16), 'log.jsonl'),
    path.join('messages', 'b'.repeat(64), 'log.jsonl')
  ]
  const before = Object.fromEntries(protectedFiles.map(file => [file, fs.readFileSync(path.join(inventory, file))]))
  const inventoryReport = preflightLegacyMigration(inventory)
  assert.equal(inventoryReport.contactsTotal, 2)
  assert.equal(inventoryReport.contactsWithRoute, 2)
  assert.equal(inventoryReport.activeDirectPins, 1)
  assert.equal(inventoryReport.activeLobbyPins, 1)
  assert.equal(inventoryReport.directConversationLogs, 2)
  assert.equal(inventoryReport.requestThreadLogs, 1)
  assert.equal(inventoryReport.orphanTopicDirectories, 1)
  assert.equal(inventoryReport.messageRecords, 3)
  assert.equal(inventoryReport.queueRecords, 1)
  assert.equal(inventoryReport.status, 'blocked')
  assert(inventoryReport.blockingIssues.includes('orphan-topic-directory'))
  assert(inventoryReport.blockingIssues.includes('unknown-sender'))
  for (const [file, bytes] of Object.entries(before)) {
    assert.deepEqual(fs.readFileSync(path.join(inventory, file)), bytes)
  }
  const rerun = preflightLegacyMigration(inventory)
  assert.deepEqual(rerun, inventoryReport)
  const output = JSON.stringify(inventoryReport)
  for (const secret of ['private label', 'private pin label', 'secret queue content', 'secret message', 'pending secret', 'orphan secret']) {
    assert.equal(output.includes(secret), false)
  }

  const malformed = createBoundDirectory('malformed')
  writeJson(path.join(malformed, 'contacts.json'), [
    contact('one'),
    contact('duplicate'),
    { id: 'unknown', theirNumber: 'unknown', theirPin: 'c0ffee', peerPublicKey: 'c'.repeat(64) },
    { id: 'broken', theirNumber: 'not-a-number' }
  ])
  const duplicatePin = contact('duplicate').theirPin
  writeJson(path.join(malformed, 'pins.json'), [pin('a3f9c2'), { id: 'broken-pin', value: duplicatePin, isActive: true }])
  const malformedTopic = path.join(malformed, 'messages', hashPin('a3f9c2'))
  fs.mkdirSync(malformedTopic, { recursive: true })
  fs.writeFileSync(path.join(malformedTopic, 'log.jsonl'), `${JSON.stringify(message('m1', 'ok'))}\nnot-json\n{"from":"missing-fields"}\n`)
  fs.writeFileSync(path.join(malformed, 'queue.jsonl'), `${JSON.stringify(queueItem)}\nnot-json\n`)
  const malformedReport = preflightLegacyMigration(malformed)
  assert.equal(malformedReport.contactsTotal, 4)
  assert.equal(malformedReport.contactsMalformed, 1)
  assert.equal(malformedReport.contactsUnknownSender, 1)
  assert.equal(malformedReport.contactDuplicates, 1)
  assert.equal(malformedReport.pinsMalformed, 1)
  assert.equal(malformedReport.messageRecords, 1)
  assert.equal(malformedReport.malformedMessageRecords, 2)
  assert.equal(malformedReport.queueRecords, 1)
  assert.equal(malformedReport.malformedQueueRecords, 1)
  assert.equal(malformedReport.status, 'blocked')
  assert(malformedReport.blockingIssues.includes('malformed-record'))

  const invalidJson = createBoundDirectory('invalid-json')
  fs.writeFileSync(path.join(invalidJson, 'pins.json'), '{invalid\n')
  const invalidReport = preflightLegacyMigration(invalidJson)
  assert.equal(invalidReport.pinsMalformed, 1)
  assert.deepEqual(invalidReport.malformedFiles, ['pins'])
  assert.equal(invalidReport.status, 'blocked')

  const cliHome = path.join(root, 'cli-home')
  const cliDirectory = path.join(cliHome, '.0x0')
  fs.mkdirSync(cliDirectory, { recursive: true })
  const cliResult = childProcess.execFileSync(process.execPath, [BIN, 'migrate', 'preflight', '--json'], {
    cwd: CLI_DIR,
    env: { ...process.env, HOME: cliHome, USERPROFILE: cliHome, APPDATA: cliHome },
    encoding: 'utf8'
  })
  const cliReport = JSON.parse(cliResult)
  assert.equal(cliReport.kind, 'legacy-migration-preflight-report')
  assert.equal(cliReport.status, 'not-initialized')
  assert.deepEqual(fs.readdirSync(cliDirectory), [])
  const applyResult = childProcess.spawnSync(process.execPath, [BIN, 'migrate', 'preflight', '--apply'], {
    cwd: CLI_DIR,
    env: { ...process.env, HOME: cliHome, USERPROFILE: cliHome, APPDATA: cliHome },
    encoding: 'utf8'
  })
  assert.notEqual(applyResult.status, 0)
  assert.match(applyResult.stderr, /unknown option '--apply'/)
  assert.deepEqual(fs.readdirSync(cliDirectory), [])

  const symlink = createBoundDirectory('symlink')
  const target = path.join(symlink, 'contacts-target.json')
  writeJson(target, [contact('target')])
  const link = path.join(symlink, 'contacts.json')
  try {
    fs.symlinkSync(target, link, 'file')
    const symlinkReport = preflightLegacyMigration(symlink)
    assert.deepEqual(symlinkReport.malformedFiles, ['contacts'])
    assert(symlinkReport.blockingIssues.includes('malformed-record'))
  } catch (error) {
    if (error.code !== 'EPERM' && error.code !== 'EEXIST') throw error
  }

  console.log('migration preflight tests: ok')
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
