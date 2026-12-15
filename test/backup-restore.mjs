// backup/restore are "number backup": the public number as 12 words (docs/adr/0005).
// restore must never silently replace a different number already on the device.
import assert from 'assert'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawnSync } from 'child_process'
import { fileURLToPath } from 'url'

const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '../bin/c0x0.js')
const home = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-backup-'))
const run = (...args) => spawnSync(process.execPath, [bin, ...args], { env: { ...process.env, ZX0_HOME: home }, encoding: 'utf8' })
const number = () => JSON.parse(fs.readFileSync(path.join(home, 'identity.json'), 'utf8')).number

try {
  assert.equal(run('init').status, 0)
  const mine = number()
  const backup = run('backup')
  assert.match(backup.stdout, /number backup/)
  assert.match(backup.stdout, /not a recovery key/)
  const words = backup.stdout.split('\n').map(l => l.match(/^\s+\d+\.\s+(\S+)/)?.[1]).filter(Boolean)
  assert.equal(words.length, 12)

  // Same number again: no change.
  assert.equal(run('restore', ...words).status, 0)
  assert.equal(number(), mine)

  // A different number is refused without --force, and the file is untouched.
  const other = mine === '0x0-111-2222-3333' ? '0x0-444-5555-6666' : '0x0-111-2222-3333'
  const refused = run('restore', other)
  assert.equal(refused.status, 1)
  assert.match(refused.stdout, /--force/)
  assert.equal(number(), mine)

  // With --force it is replaced; the 12 words decode to the same number as typing it.
  assert.equal(run('restore', other, '--force').status, 0)
  assert.equal(number(), other)
  assert.equal(run('restore', ...words, '--force').status, 0)
  assert.equal(number(), mine)

  assert.equal(run('restore', 'not', 'valid').status, 1)
  assert.equal(number(), mine)
} finally {
  fs.rmSync(home, { recursive: true, force: true })
}
console.log('backup/restore tests: ok')
