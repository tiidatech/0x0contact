// `renew` asks first; without a terminal it refuses unless --yes is given.
import assert from 'assert'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawnSync } from 'child_process'
import { fileURLToPath } from 'url'

const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '../bin/c0x0.js')
const home = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-renew-'))
const run = (...args) => spawnSync(process.execPath, [bin, ...args], { env: { ...process.env, ZX0_HOME: home }, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
const number = () => JSON.parse(fs.readFileSync(path.join(home, 'identity.json'), 'utf8')).number
const activePins = () => JSON.parse(fs.readFileSync(path.join(home, 'pins.json'), 'utf8')).filter(p => p.isActive).length

try {
  assert.equal(run('init').status, 0)
  assert.equal(run('pin', 'new', '--label', 'a').status, 0)
  const before = number()
  const pinsBefore = activePins()
  assert.ok(pinsBefore >= 1)

  // No terminal and no --yes: refused, nothing changes.
  const refused = run('renew')
  assert.equal(refused.status, 1)
  assert.match(refused.stdout, /renew --yes/)
  assert.equal(number(), before)
  assert.equal(activePins(), pinsBefore)

  // --yes renews and revokes every PIN.
  const renewed = run('renew', '--yes')
  assert.equal(renewed.status, 0)
  assert.notEqual(number(), before)
  assert.match(number(), /^0x0-[1-9]\d{2}-[1-9]\d{3}-[1-9]\d{3}$/)
  assert.equal(activePins(), 0)
} finally {
  fs.rmSync(home, { recursive: true, force: true })
}
console.log('renew tests: ok')
