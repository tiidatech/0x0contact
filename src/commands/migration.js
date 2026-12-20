import * as identityStore from '../storage/identity.js'
import {
  applyHumanIdentityMigration,
  dryRunHumanIdentityMigration
} from '../storage/human-identity.js'
import { preflightLegacyMigration } from '../storage/migration-preflight.js'
import {
  buildHumanIdentityMigrationReport,
  buildLegacyMigrationPreflightReport,
  safeMigrationErrorCode
} from '../core/migration-report.js'
import { DEFAULT_FEATURE_FLAGS } from '../core/feature-flags.js'

function failedReport(error) {
  const check = error?.code === 'INVALID_LEGACY_IDENTITY'
    ? 'legacy-identity'
    : 'human-identity'
  return {
    status: 'failed',
    check,
    action: 'blocked',
    errorCode: safeMigrationErrorCode(error?.code)
  }
}

function printReport(report, json) {
  if (json) {
    console.log(JSON.stringify(report))
    return
  }
  console.log(`status: ${report.status}`)
  console.log(`check: ${report.check}`)
  console.log(`action: ${report.action}`)
  if (report.errorCode) console.log(`error: ${report.errorCode}`)
}

export function cmdMigrateIdentity({ apply = false, json = false } = {}) {
  let report
  let failed = false
  try {
    const directory = identityStore.getIdentityDirectory()

    if (apply) {
      report = applyHumanIdentityMigration(directory)
    } else {
      report = dryRunHumanIdentityMigration(directory)
    }
  } catch (error) {
    report = failedReport(error)
    failed = true
  }

  printReport(buildHumanIdentityMigrationReport(report, { apply }), json)
  if (failed) process.exitCode = 1
}

function printPreflightReport(report, json) {
  if (json) {
    console.log(JSON.stringify(report))
    return
  }
  console.log(`status: ${report.status}`)
  console.log(`identity: ${report.identityState}`)
  console.log(`contacts: ${report.contactsTotal}`)
  console.log(`pins: ${report.pinsTotal}`)
  console.log(`messages: ${report.messageRecords}`)
  console.log(`queue: ${report.queueRecords}`)
  console.log(`blocking: ${report.blockingIssues.length ? report.blockingIssues.join(',') : 'none'}`)
  if (report.blockingIssues.includes('identity-unbound')) console.log('// to bind it, run: c0x0 migrate identity --apply')
}

export function cmdMigratePreflight({ json = false } = {}) {
  const directory = identityStore.getIdentityDirectory()
  let report
  try {
    report = preflightLegacyMigration(directory)
  } catch {
    report = buildLegacyMigrationPreflightReport({
      featureEnabled: DEFAULT_FEATURE_FLAGS.pairwise_connection_v1,
      status: 'blocked',
      identityState: 'invalid',
      malformedFiles: ['storage'],
      blockingIssues: ['malformed-record']
    })
  }
  printPreflightReport(report, json)
  if (report.status === 'blocked') process.exitCode = 1
}
