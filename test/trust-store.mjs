/**
 * Trust store shared by several processes: each process loads its own copy of the
 * module (simulated with separate module instances) against the same file.
 */

import assert from 'assert'
import fs from 'fs'
import os from 'os'
import path from 'path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-trust-'))
process.env.HOME = home
process.env.USERPROFILE = home

const webUi = await import('../src/storage/trust.js?process=web')
const mcp = await import('../src/storage/trust.js?process=mcp')
const KEY_A = 'aa'.repeat(32)
const KEY_B = 'bb'.repeat(32)

let passed = 0
let failed = 0
function test(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); passed++ } catch (e) { console.log(`  ✗ ${name}\n    ${e.message}`); failed++ }
}

console.log('\nTrust store')

test('a key pinned by one process is respected by another', () => {
  assert.deepStrictEqual(webUi.check('chan', KEY_A, 'allowed'), { consent: 'allowed', keyChanged: false })
  assert.deepStrictEqual(mcp.check('chan', KEY_B, 'allowed'), { consent: 'unknown', keyChanged: true })
  assert.deepStrictEqual(webUi.check('chan', KEY_A, 'allowed'), { consent: 'allowed', keyChanged: false })
})

test('consent set in one process is seen by the other', () => {
  mcp.set('chan', KEY_A, 'denied')
  assert.strictEqual(webUi.check('chan', KEY_A, 'allowed').consent, 'denied')
})

test('records from both processes survive each other\'s writes', () => {
  webUi.check('one', KEY_A, 'allowed')
  mcp.check('two', KEY_B, 'unknown')
  const onDisk = JSON.parse(fs.readFileSync(path.join(home, '.0x0', 'trust.json'), 'utf8'))
  assert.deepStrictEqual(Object.keys(onDisk).sort(), ['chan', 'one', 'two'])
})

test('a corrupt file is refused instead of reset', () => {
  fs.writeFileSync(path.join(home, '.0x0', 'trust.json'), '{not json')
  assert.throws(() => webUi.check('chan', KEY_B, 'allowed'))
})

fs.rmSync(home, { recursive: true, force: true })
console.log(`\nTrust store: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
