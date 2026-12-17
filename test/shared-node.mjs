/** One DHT node for all channels: closing one channel ends its connections and nothing else. */
import assert from 'assert'
import crypto from 'crypto'
import fs from 'fs'
import { createRequire } from 'module'
import createTestnet from 'hyperdht/testnet.js'
import { openSwarm, renewNode } from '../src/core/shared-node.js'

const Hyperswarm = createRequire(import.meta.url)('hyperswarm')
const testnet = await createTestnet(3)
const options = { bootstrap: testnet.bootstrap }
const id = () => crypto.randomBytes(32)
const once = (emitter, event) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`no ${event} within 20 s`)), 20_000)
  emitter.once(event, value => { clearTimeout(timer); resolve(value) })
})
let failed = 0
async function test(name, fn) {
  try { await fn(); console.log(`  ✓ ${name}`) } catch (e) { failed++; console.log(`  ✗ ${name}\n    ${e.stack}`) }
}
// A channel of ours with a peer connected to it.
async function channel(seed = id(), topic = id()) {
  const mine = openSwarm({ ...options, seed })
  const here = once(mine, 'connection')
  await mine.join(topic, { server: true, client: true }).flushed()
  const peer = new Hyperswarm(options)
  const there = once(peer, 'connection')
  peer.join(topic, { server: false, client: true })
  const [conn, theirs] = await Promise.all([here, there])
  for (const c of [conn, theirs]) c.on('error', () => {})
  return { mine, conn, peer, theirs, seed, topic }
}

await test('the CLI and the worklet have the same file', () => {
  const read = path => fs.readFileSync(new URL(path, import.meta.url), 'utf8')
  const other = new URL('../../mobile/android/worklet/core/shared-node.js', import.meta.url)
  if (fs.existsSync(other)) assert.equal(read('../src/core/shared-node.js'), read('../../mobile/android/worklet/core/shared-node.js'))
})

let a, b
await test('two channels: one node, two keys', async () => {
  a = await channel()
  b = await channel()
  assert.equal(a.mine.dht, b.mine.dht)
  assert.notDeepEqual(a.mine.keyPair.publicKey, b.mine.keyPair.publicKey)
})

await test('closing one ends its connections; the other keeps working', async () => {
  const gone = once(a.theirs, 'close')
  await a.mine.destroy()
  await gone
  assert.ok(a.conn.destroyed)
  assert.ok(!b.conn.destroyed && !b.mine.dht.destroyed)
  const heard = once(b.theirs, 'data')
  b.conn.write('still here')
  assert.equal((await heard).toString(), 'still here')
})

await test('a closed channel can be opened again at once, and nothing piles up on the node', async () => {
  const before = b.mine.dht.listenerCount('network-change')
  await a.peer.destroy()
  for (let i = 0; i < 3; i++) {
    const again = await channel(a.seed, a.topic)
    await Promise.all([again.mine.destroy(), again.peer.destroy()])
  }
  assert.equal(b.mine.dht.listenerCount('network-change'), before)
  assert.equal(b.mine.dht.listening.size, 1)
})

await test('a renewed node serves new channels; the old one closes with its last user', async () => {
  const old = b.mine.dht
  renewNode()
  const c = await channel()
  assert.notEqual(c.mine.dht, old)
  assert.ok(!b.conn.destroyed)
  await Promise.all([b.mine.destroy(), b.mine.destroy()])
  assert.ok(old.destroyed && !c.mine.dht.destroyed)
  await c.mine.destroy()
  assert.ok(c.mine.dht.destroyed)
  await Promise.all([b.peer.destroy(), c.peer.destroy()])
})

await test('a first packet that makes no sense does not end the process', async () => {
  // hyperdht before 6.37 threw out of the process on another version or a missing stream id.
  const require = createRequire(import.meta.url)
  const DHT = require('hyperdht')
  const NoiseWrap = require('hyperdht/lib/noise-wrap')
  const c = await channel()
  const stranger = new DHT(options)
  for (const bytes of ['02', '01000000']) {
    const createHandshake = (keyPair, key) => { const h = new NoiseWrap(keyPair, key); h.send = () => h.handshake.send(Buffer.from(bytes, 'hex')); return h }
    const conn = stranger.connect(c.mine.keyPair.publicKey, { createHandshake })
    await new Promise(resolve => conn.on('error', () => {}).on('close', resolve))
  }
  assert.ok(!c.conn.destroyed)
  await Promise.all([c.mine.destroy(), c.peer.destroy(), stranger.destroy()])
})

await testnet.destroy()
console.log(failed ? `\n${failed} failed` : '\nshared node: ok')
process.exit(failed ? 1 : 0)
