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

// How long a waiting device keeps its place is read when the module loads: these two do not hold
// it at all (as before there was such a time), `holding` below holds it as shipped.
process.env.ZX0_TEST_WAITING_HOLD_MS = '0'
const webUi = await import('../src/storage/trust.js?process=web')
const mcp = await import('../src/storage/trust.js?process=mcp')
delete process.env.ZX0_TEST_WAITING_HOLD_MS
const holding = await import('../src/storage/trust.js?process=holding')
const { admitPeer } = await import('../src/core/peer-gate.js')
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

test('a waiting device that proved the PIN keeps its place; one that did not keeps it for a while', () => {
  const [C, D, E] = ['cc', 'dd', 'ee'].map(k => k.repeat(32))
  const file = path.join(home, '.0x0', 'trust.json')
  const stored = () => JSON.parse(fs.readFileSync(file, 'utf8')).hold
  const writes = () => fs.statSync(file).ino // a write renames a new file into place
  assert.strictEqual(holding.WAITING_HOLD_MS, 60_000)
  holding.check('hold', KEY_A, 'allowed')

  // Someone who only has the address comes with one new key after another.
  assert.deepStrictEqual(holding.check('hold', KEY_B, 'allowed'), { consent: 'unknown', keyChanged: true })
  const before = writes()
  assert.deepStrictEqual(holding.check('hold', C, 'allowed'), { consent: 'unknown', keyChanged: true, held: true })
  assert.deepStrictEqual(holding.check('hold', D, 'allowed'), { consent: 'unknown', keyChanged: true, held: true })
  assert.deepStrictEqual(holding.check('hold', KEY_B, 'allowed'), { consent: 'unknown', keyChanged: true }, 'the one that waits, again')
  assert.strictEqual(holding.waiting('hold').key, KEY_B)
  assert.strictEqual(writes(), before, 'none of these wrote to disk')
  assert.strictEqual(holding.decide('hold', C, 'allowed'), false, 'a key that does not wait cannot be let in')

  // The person's new device proves the PIN: it takes the place at once, and keeps it.
  assert.deepStrictEqual(holding.check('hold', E, 'allowed', { proven: true }), { consent: 'unknown', keyChanged: true })
  assert.deepStrictEqual(stored().rejected.key, E)
  assert.strictEqual(stored().rejected.proven, true)
  assert.strictEqual(holding.check('hold', D, 'allowed').held, true)
  // Also long after: an unproven key never pushes out a proven one.
  const records = JSON.parse(fs.readFileSync(file, 'utf8'))
  records.hold.rejected.at = Date.now() - 10 * 60_000
  fs.writeFileSync(file, JSON.stringify(records))
  assert.strictEqual(holding.check('hold', D, 'allowed').held, true)
  assert.strictEqual(holding.waiting('hold').key, E)
  // Another device that proves the PIN is the latest of those.
  assert.strictEqual(holding.check('hold', C, 'allowed', { proven: true }).held, undefined)
  assert.strictEqual(holding.waiting('hold').key, C)
  assert.ok(holding.decide('hold', C, 'allowed'))
  assert.deepStrictEqual(holding.check('hold', C, 'allowed'), { consent: 'allowed', keyChanged: false, how: 'owner' })

  // Among devices that did not prove it, the next one gets the place once the time is up.
  holding.check('hold2', KEY_A, 'allowed')
  holding.check('hold2', KEY_B, 'allowed')
  const later = JSON.parse(fs.readFileSync(file, 'utf8'))
  later.hold2.rejected.at = Date.now() - 61_000
  fs.writeFileSync(file, JSON.stringify(later))
  assert.strictEqual(holding.check('hold2', D, 'allowed').held, undefined)
  assert.strictEqual(holding.waiting('hold2').key, D)
  // A first device that may not be pinned waits by the same rule.
  assert.deepStrictEqual(holding.check('hold3', KEY_A, 'allowed', { pin: false }), { consent: 'unknown', keyChanged: true, first: true })
  assert.deepStrictEqual(holding.check('hold3', KEY_B, 'allowed', { pin: false }), { consent: 'unknown', keyChanged: true, first: true, held: true })
  for (const channel of ['hold', 'hold2', 'hold3']) holding.forget(channel)
})

test('the gate: a device that finds the waiting place taken is closed and not shown as waiting', () => {
  const [C, D] = ['cc', 'dd'].map(k => k.repeat(32))
  const conn = (key, proof) => ({ remotePublicKey: Buffer.from(key, 'hex'), proof, pinStrong: true, viaRelay: false, destroyed: false, on() {}, destroy() { this.destroyed = true }, sendProof() {} })
  const known = conn(KEY_A, 'proven')
  assert.deepStrictEqual(admitPeer({ channelId: 'gate', conn: known }), { peer: { key: KEY_A, consent: 'allowed', keyChanged: false, how: 'proof' } })
  assert.strictEqual(known.destroyed, false)
  // An older 0x0 (no proof) waits; the next keys that prove nothing find the place taken.
  const first = conn(KEY_B, 'none')
  assert.deepStrictEqual(admitPeer({ channelId: 'gate', conn: first }), { rejected: KEY_B })
  const cycled = conn(C, 'none')
  assert.deepStrictEqual(admitPeer({ channelId: 'gate', conn: cycled }), { held: true })
  assert.ok(first.destroyed && cycled.destroyed, 'both are closed before anything is written')
  // The person's new device proves the PIN: it is the one shown as waiting from then on.
  assert.deepStrictEqual(admitPeer({ channelId: 'gate', conn: conn(D, 'proven') }), { rejected: D })
  assert.deepStrictEqual(admitPeer({ channelId: 'gate', conn: conn(C, 'none') }), { held: true })
  assert.deepStrictEqual(admitPeer({ channelId: 'gate', conn: conn(KEY_B, 'weak') }), { held: true }, 'a proof on a short PIN counts for nothing')
  assert.strictEqual(holding.waiting('gate').key, D)
  // A false proof is never let in and never waits.
  assert.deepStrictEqual(admitPeer({ channelId: 'gate', conn: conn('ee'.repeat(32), 'bad') }), {})
  // No device known yet, and none of them proved the PIN: the first waits, the next is told apart as a first contact too.
  assert.deepStrictEqual(admitPeer({ channelId: 'gate-first', conn: conn(KEY_B, 'none') }), { rejected: KEY_B, first: true })
  assert.deepStrictEqual(admitPeer({ channelId: 'gate-first', conn: conn(C, 'none') }), { held: true, first: true })
  for (const channel of ['gate', 'gate-first']) holding.forget(channel)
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
