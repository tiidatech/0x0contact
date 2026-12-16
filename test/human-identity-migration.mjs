import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  FEATURE_FLAG_NAMES,
  isFeatureEnabled,
  readFeatureFlags
} from '../src/core/feature-flags.js'
import {
  isValidHumanIdentity
} from '../src/core/human-identity.js'
import { ensureIdentityAnchor } from '../src/core/identity-anchor.js'
import {
  applyHumanIdentityMigration,
  dryRunHumanIdentityMigration,
  ensureHumanIdentity
} from '../src/storage/human-identity.js'

const CLI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CLI = path.join(CLI_DIR, 'bin', 'c0x0.js')
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-human-identity-'))

function legacyIdentity() {
  return { number: '0x0-123-4567-8901', createdAt: 100 }
}

function runCli(args, home) {
  return childProcess.execFileSync(process.execPath, [CLI, ...args], {
    cwd: CLI_DIR,
    env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home },
    encoding: 'utf8'
  })
}

function runCliResult(args, home) {
  return childProcess.spawnSync(process.execPath, [CLI, ...args], {
    cwd: CLI_DIR,
    env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home },
    encoding: 'utf8'
  })
}

function readFiles(directory, relativePaths) {
  return Object.fromEntries(relativePaths.map(relativePath => [
    relativePath,
    fs.readFileSync(path.join(directory, relativePath))
  ]))
}

function assertFilesUnchanged(directory, before) {
  for (const [relativePath, bytes] of Object.entries(before)) {
    assert.deepEqual(fs.readFileSync(path.join(directory, relativePath)), bytes)
  }
}

try {
  assert.deepEqual(readFeatureFlags({}), Object.fromEntries(
    FEATURE_FLAG_NAMES.map(name => [name, false])
  ))
  assert.equal(isFeatureEnabled('unknown_v1', { unknown_v1: 'true' }), false)
  assert.equal(isFeatureEnabled('human_identity_anchor_v1', { human_identity_anchor_v1: true }), true)
  assert.equal(isFeatureEnabled('human_identity_anchor_v1', { human_identity_anchor_v1: 'true' }), false)
  assert.equal(isFeatureEnabled('human_identity_anchor_v1', { human_identity_anchor_v1: 'TRUE' }), false)
  assert.equal(isFeatureEnabled('human_identity_anchor_v1', { human_identity_anchor_v1: '1' }), false)
  assert.equal(readFeatureFlags({ human_identity_anchor_v1: 'true' }).human_identity_anchor_v1, false)
  assert.deepEqual(Object.keys(readFeatureFlags({ unknown_v1: true })).sort(), [...FEATURE_FLAG_NAMES].sort())

  const directory = path.join(tmpRoot, 'direct')
  fs.mkdirSync(directory, { recursive: true })
  const identity = legacyIdentity()
  fs.writeFileSync(path.join(directory, 'identity.json'), JSON.stringify(identity, null, 2) + '\n')
  fs.writeFileSync(path.join(directory, 'pins.json'), '[{"marker":"pins"}]\n')
  fs.writeFileSync(path.join(directory, 'contacts.json'), '[{"marker":"contacts"}]\n')
  fs.writeFileSync(path.join(directory, 'queue.jsonl'), '{"marker":"queue"}\n')
  fs.mkdirSync(path.join(directory, 'messages', 'topic'), { recursive: true })
  fs.writeFileSync(path.join(directory, 'messages', 'topic', 'log.jsonl'), '{"marker":"message"}\n')
  const protectedPaths = [
    'identity.json',
    'pins.json',
    'contacts.json',
    'queue.jsonl',
    path.join('messages', 'topic', 'log.jsonl')
  ]
  const protectedBefore = readFiles(directory, protectedPaths)
  const beforeDryRun = fs.readdirSync(directory).sort()

  const dryRun = dryRunHumanIdentityMigration(directory)
  assert.deepEqual(dryRun, {
    status: 'ready',
    check: 'human-identity',
    action: 'would-create'
  })
  assert.deepEqual(fs.readdirSync(directory).sort(), beforeDryRun)
  assert.equal(fs.existsSync(path.join(directory, 'identity-anchor.json')), false)
  assert.equal(fs.existsSync(path.join(directory, 'human-identity.json')), false)

  const legacyWithoutTimestampDirectory = path.join(tmpRoot, 'legacy-without-timestamp')
  fs.mkdirSync(legacyWithoutTimestampDirectory, { recursive: true })
  const legacyWithoutTimestamp = { number: identity.number }
  fs.writeFileSync(
    path.join(legacyWithoutTimestampDirectory, 'identity.json'),
    JSON.stringify(legacyWithoutTimestamp, null, 2) + '\n'
  )
  const legacyWithoutTimestampResult = applyHumanIdentityMigration(
    legacyWithoutTimestampDirectory,
    { now: () => 150 }
  )
  assert.equal(legacyWithoutTimestampResult.status, 'bound')
  assert.equal(
    JSON.parse(fs.readFileSync(
      path.join(legacyWithoutTimestampDirectory, 'human-identity.json'),
      'utf8'
    )).createdAt,
    150
  )

  const applied = applyHumanIdentityMigration(directory, {
    now: () => 200
  })
  assert.deepEqual(applied, {
    status: 'bound',
    check: 'human-identity',
    action: 'created'
  })
  const sidecarPath = path.join(directory, 'human-identity.json')
  const anchorPath = path.join(directory, 'identity-anchor.json')
  const sidecarBytes = fs.readFileSync(sidecarPath, 'utf8')
  const anchorBytes = fs.readFileSync(anchorPath, 'utf8')
  const sidecar = JSON.parse(sidecarBytes)
  assert.equal(isValidHumanIdentity(sidecar), true)
  assert.equal(sidecar.schemaVersion, 1)
  assert.equal(sidecar.kind, 'human-identity-local')
  assert.equal(sidecar.revision, 1)
  assert.equal(sidecar.legacySource, 'identity.json')
  assert.equal(sidecar.createdAt, 100)
  assert.equal(sidecar.boundAt, 200)
  assert.equal(sidecar.number, undefined)
  assert.equal(sidecar.pin, undefined)
  assert.equal(sidecar.handle, undefined)
  assert.match(sidecar.anchorId, /^[0-9a-f]{64}$/)
  assert.equal(isValidHumanIdentity({ ...sidecar, handle: 'not-allowed' }), false)
  assertFilesUnchanged(directory, protectedBefore)

  const unchanged = applyHumanIdentityMigration(directory, {
    now: () => 999
  })
  assert.deepEqual(unchanged, {
    status: 'bound',
    check: 'human-identity',
    action: 'unchanged'
  })
  assert.equal(fs.readFileSync(sidecarPath, 'utf8'), sidecarBytes)
  assert.equal(fs.readFileSync(anchorPath, 'utf8'), anchorBytes)
  assert.equal(fs.existsSync(path.join(directory, 'human-identity.lock')), false)
  assert.equal(
    fs.readdirSync(directory).some(name => name.startsWith('human-identity.json.') && name.endsWith('.tmp')),
    false
  )

  const malformedDirectory = path.join(tmpRoot, 'malformed')
  fs.mkdirSync(malformedDirectory, { recursive: true })
  const malformedPath = path.join(malformedDirectory, 'human-identity.json')
  fs.writeFileSync(malformedPath, '{"schemaVersion":1}\n')
  const malformedBefore = fs.readFileSync(malformedPath, 'utf8')
  assert.throws(
    () => applyHumanIdentityMigration(malformedDirectory),
    error => error.code === 'INVALID_HUMAN_IDENTITY'
  )
  assert.equal(fs.readFileSync(malformedPath, 'utf8'), malformedBefore)
  assert.equal(fs.existsSync(path.join(malformedDirectory, 'identity-anchor.json')), false)

  const mismatchDirectory = path.join(tmpRoot, 'mismatch')
  fs.mkdirSync(mismatchDirectory, { recursive: true })
  fs.writeFileSync(
    path.join(mismatchDirectory, 'identity.json'),
    JSON.stringify(identity, null, 2) + '\n'
  )
  const anchorA = ensureIdentityAnchor(mismatchDirectory, { createdAt: 100, now: () => 101 })
  ensureHumanIdentity(mismatchDirectory, anchorA, { boundAt: 102 })
  const mismatchSidecarBefore = fs.readFileSync(path.join(mismatchDirectory, 'human-identity.json'), 'utf8')
  const anchorFile = path.join(mismatchDirectory, 'identity-anchor.json')
  fs.writeFileSync(anchorFile, JSON.stringify({
    ...anchorA,
    canonicalId: 'b'.repeat(64)
  }, null, 2) + '\n')
  assert.throws(
    () => applyHumanIdentityMigration(mismatchDirectory),
    error => error.code === 'HUMAN_IDENTITY_ANCHOR_MISMATCH'
  )
  assert.equal(fs.readFileSync(path.join(mismatchDirectory, 'human-identity.json'), 'utf8'), mismatchSidecarBefore)

  const busyDirectory = path.join(tmpRoot, 'busy')
  fs.mkdirSync(busyDirectory, { recursive: true })
  fs.writeFileSync(path.join(busyDirectory, 'human-identity.lock'), '')
  const busyAnchor = ensureIdentityAnchor(busyDirectory, { createdAt: 100, now: () => 101 })
  assert.throws(
    () => ensureHumanIdentity(busyDirectory, busyAnchor, { boundAt: 102 }),
    error => error.code === 'HUMAN_IDENTITY_BUSY'
  )
  assert.equal(fs.existsSync(path.join(busyDirectory, 'human-identity.lock')), true)
  assert.equal(fs.existsSync(path.join(busyDirectory, 'human-identity.json')), false)

  const orphanDirectory = path.join(tmpRoot, 'orphan')
  fs.mkdirSync(orphanDirectory, { recursive: true })
  const orphanAnchor = ensureIdentityAnchor(orphanDirectory, { createdAt: 100, now: () => 101 })
  ensureHumanIdentity(orphanDirectory, orphanAnchor, { boundAt: 102 })
  assert.throws(
    () => dryRunHumanIdentityMigration(orphanDirectory),
    error => error.code === 'INVALID_LEGACY_IDENTITY'
  )

  const noLegacyDirectory = path.join(tmpRoot, 'no-legacy-apply')
  fs.mkdirSync(noLegacyDirectory, { recursive: true })
  assert.deepEqual(applyHumanIdentityMigration(noLegacyDirectory), {
    status: 'not-initialized',
    check: 'legacy-identity',
    action: 'none'
  })
  assert.deepEqual(fs.readdirSync(noLegacyDirectory), [])

  const cliHome = path.join(tmpRoot, 'cli')
  const cliDirectory = path.join(cliHome, '.0x0')
  fs.mkdirSync(cliDirectory, { recursive: true })
  fs.writeFileSync(path.join(cliDirectory, 'identity.json'), JSON.stringify(identity, null, 2) + '\n')
  const cliDryRun = JSON.parse(runCli(['migrate', 'identity', '--json'], cliHome))
  assert.deepEqual(cliDryRun, {
    schemaVersion: 1,
    kind: 'human-identity-migration-report',
    migration: 'human_identity_local_v1',
    mode: 'dry-run',
    featureEnabled: false,
    status: 'ready',
    check: 'human-identity',
    action: 'would-create'
  })
  assert.equal(fs.existsSync(path.join(cliDirectory, 'identity-anchor.json')), false)
  assert.equal(fs.existsSync(path.join(cliDirectory, 'human-identity.json')), false)

  const cliApply = JSON.parse(runCli(['migrate', 'identity', '--apply', '--json'], cliHome))
  assert.deepEqual(cliApply, {
    schemaVersion: 1,
    kind: 'human-identity-migration-report',
    migration: 'human_identity_local_v1',
    mode: 'apply',
    featureEnabled: false,
    status: 'bound',
    check: 'human-identity',
    action: 'created'
  })
  const cliOutput = runCli(['migrate', 'identity', '--json'], cliHome)
  assert.equal(cliOutput.includes(identity.number), false)
  assert.equal(cliOutput.includes(JSON.parse(fs.readFileSync(path.join(cliDirectory, 'identity-anchor.json'), 'utf8')).canonicalId), false)
  const boundReport = JSON.parse(cliOutput)
  assert.equal(boundReport.status, 'bound')
  assert.equal(boundReport.action, 'unchanged')

  const cliSidecarPath = path.join(cliDirectory, 'human-identity.json')
  const cliSidecarBeforeRenew = fs.readFileSync(cliSidecarPath)
  runCli(['renew', '--yes'], cliHome)
  assert.deepEqual(fs.readFileSync(cliSidecarPath), cliSidecarBeforeRenew)

  const missingIdentityHome = path.join(tmpRoot, 'missing')
  fs.mkdirSync(path.join(missingIdentityHome, '.0x0'), { recursive: true })
  assert.deepEqual(
    JSON.parse(runCli(['migrate', 'identity', '--json'], missingIdentityHome)),
    {
      schemaVersion: 1,
      kind: 'human-identity-migration-report',
      migration: 'human_identity_local_v1',
      mode: 'dry-run',
      featureEnabled: false,
      status: 'not-initialized',
      check: 'legacy-identity',
      action: 'none'
    }
  )

  const failedHome = path.join(tmpRoot, 'failed-cli')
  const failedDirectory = path.join(failedHome, '.0x0')
  fs.mkdirSync(failedDirectory, { recursive: true })
  fs.writeFileSync(path.join(failedDirectory, 'identity.json'), JSON.stringify(identity))
  fs.writeFileSync(path.join(failedDirectory, 'human-identity.json'), '{"invalid":true}\n')
  const failedResult = runCliResult(['migrate', 'identity', '--json'], failedHome)
  assert.equal(failedResult.status, 1)
  assert.deepEqual(JSON.parse(failedResult.stdout), {
    schemaVersion: 1,
    kind: 'human-identity-migration-report',
    migration: 'human_identity_local_v1',
    mode: 'dry-run',
    featureEnabled: false,
    status: 'failed',
    check: 'human-identity',
    action: 'blocked',
    errorCode: 'INVALID_HUMAN_IDENTITY'
  })

  console.log('human identity migration tests: ok')
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
}
