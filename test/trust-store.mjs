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

test('a first device that may not be pinned waits; a proven or allowed one becomes the known one', () => {
  const C = 'cc'.repeat(32)
  assert.deepStrictEqual(mcp.check('first', KEY_A, 'allowed', { pin: false }), { consent: 'unknown', keyChanged: true, first: true })
  assert.strictEqual(webUi.waiting('first').key, KEY_A)
  assert.strictEqual(webUi.waiting('first').first, true)
  assert.ok(mcp.decide('first', KEY_A, 'denied'))
  assert.strictEqual(mcp.check('first', KEY_A, 'allowed').consent, 'denied', 'denied stays denied without a known device')
  assert.strictEqual(mcp.check('first', KEY_B, 'allowed').consent, 'allowed')
  assert.strictEqual(mcp.check('first', KEY_B, 'allowed', { pin: false }).consent, 'allowed', 'the known device needs no proof')
  assert.strictEqual(mcp.check('first', KEY_A, 'allowed').consent, 'denied')
  mcp.check('second', KEY_A, 'allowed', { pin: false })
  assert.ok(mcp.decide('second', KEY_A, 'allowed'))
  assert.strictEqual(mcp.check('second', KEY_A, 'allowed', { pin: false }).consent, 'allowed')
  assert.strictEqual(mcp.check('second', C, 'allowed').consent, 'unknown')
  assert.strictEqual(webUi.waiting('second').first, false)
  for (const channel of ['first', 'second']) mcp.forget(channel)
})

test('how a first device was let in is kept with it and told each time', () => {
  assert.deepStrictEqual(mcp.check('how', KEY_A, 'allowed', { how: 'proof' }), { consent: 'allowed', keyChanged: false, how: 'proof' })
  assert.deepStrictEqual(webUi.check('how', KEY_A, 'allowed', { pin: false }), { consent: 'allowed', keyChanged: false, how: 'proof' })
  assert.strictEqual(webUi.check('how', KEY_B, 'allowed', { how: 'proof' }).consent, 'unknown', 'a proof does not replace the known device')
  assert.ok(mcp.decide('how', KEY_B, 'allowed'))
  assert.strictEqual(webUi.check('how', KEY_B, 'allowed').how, 'owner')
  assert.ok(mcp.setPinned('how', KEY_B, 'denied'))
  assert.strictEqual(webUi.check('how', KEY_B, 'allowed').how, 'owner', 'kept when the consent changes')
  assert.deepStrictEqual(mcp.check('old', KEY_A, 'allowed'), { consent: 'allowed', keyChanged: false }, 'none given: none kept')
  for (const channel of ['how', 'old']) mcp.forget(channel)
})

test('a waiting device: latest only, decided by its exact key, seen by every process', () => {
  const KEY_C = 'cc'.repeat(32)
  webUi.check('w', KEY_A, 'allowed')
  assert.strictEqual(mcp.waiting('w'), null)
  webUi.check('w', KEY_B, 'allowed')
  webUi.check('w', KEY_C, 'allowed')
  assert.strictEqual(mcp.waiting('w').key, KEY_C)
  assert.strictEqual(mcp.decide('w', KEY_B, 'allowed'), false)
  assert.strictEqual(mcp.decide('w', KEY_C.slice(0, 16), 'allowed'), false)
  assert.strictEqual(mcp.decide('w', KEY_C, 'denied'), true)
  assert.strictEqual(webUi.check('w', KEY_C, 'allowed').consent, 'denied')
  assert.strictEqual(webUi.check('w', KEY_A, 'allowed').consent, 'allowed')
  webUi.check('w', KEY_B, 'allowed')
  assert.strictEqual(webUi.decide('w', KEY_B, 'allowed'), true)
  assert.deepStrictEqual(mcp.check('w', KEY_B, 'allowed'), { consent: 'allowed', keyChanged: false, how: 'owner' })
  assert.strictEqual(mcp.setPinned('w', KEY_A, 'denied'), false, 'a decision about the old device cannot undo the new one')
  assert.strictEqual(mcp.check('w', KEY_A, 'allowed').keyChanged, true)
  assert.strictEqual(mcp.check('w', KEY_C, 'allowed').consent, 'denied', 'still kept out after a re-pin')
})

test('records from both processes survive each other\'s writes', () => {
  webUi.check('one', KEY_A, 'allowed')
  mcp.check('two', KEY_B, 'unknown')
  const onDisk = JSON.parse(fs.readFileSync(path.join(home, '.0x0', 'trust.json'), 'utf8'))
  assert.deepStrictEqual(Object.keys(onDisk).sort(), ['chan', 'one', 'two', 'w'])
})

test('a corrupt file is refused instead of reset', () => {
  fs.writeFileSync(path.join(home, '.0x0', 'trust.json'), '{not json')
  assert.throws(() => webUi.check('chan', KEY_B, 'allowed'))
})

fs.rmSync(home, { recursive: true, force: true })
console.log(`\nTrust store: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
