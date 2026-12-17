/** Proof of number + PIN (ADR 0014): tied to one connection and one side, not to the topic. */
import assert from 'assert'
import crypto from 'crypto'
import fs from 'fs'
import { createProof, pinProof, readProof } from '../src/core/pin-proof.js'

const proof = pinProof('0x0-123-4567-8901', 'a1b2c3d4e5f60718')
const side = (isInitiator, handshakeHash = Buffer.alloc(64, 1)) => ({ isInitiator, handshakeHash })
const read = (frame, conn, p = proof) => readProof(p, conn, Buffer.from(frame))
const mine = createProof(proof, side(true))

assert.equal(read(mine, side(false)), 'proof')
assert.equal(read(createProof(proof, side(false)), side(true)), 'proof')
assert.equal(read(mine, side(true)), 'bad', 'sent back to its sender')
assert.equal(read(mine, side(false, Buffer.alloc(64, 2))), 'bad', 'passed on to another connection')
assert.equal(read(mine, side(false), pinProof('0x0-123-4567-8901', 'a1b2c3d4e5f60719')), 'bad')
const topic = crypto.createHash('sha256').update('0x0:0x0-123-4567-8901:a1b2c3d4e5f60718:0x0-v1-2026').digest()
assert.equal(read(createProof({ key: topic }, side(true)), side(false)), 'bad', 'made from the topic')
for (const other of ['{"type":"hello"}', 'not json', 'null', '[]', '""']) assert.equal(read(other, side(false)), 'other')
for (const bad of ['{"type":"proof"}', '{"type":"proof","mac":null}', '{"type":"proof","mac":["x"]}']) assert.equal(read(bad, side(false)), 'bad')
assert.equal(proof.strong, true)
assert.equal(pinProof('0x0-123-4567-8901', 'a1b2c3').strong, false)

const worklet = new URL('../../mobile/android/worklet/core/pin-proof.js', import.meta.url)
if (fs.existsSync(worklet)) {
  const body = url => fs.readFileSync(url, 'utf8').split('\n').slice(1).join('\n')
  assert.equal(body(worklet), body(new URL('../src/core/pin-proof.js', import.meta.url)), 'the worklet has the same code')
}
console.log('pin proof: ok')
