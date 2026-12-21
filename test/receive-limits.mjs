/**
 * Limits on what arrives from other devices (receive-limits.js, public-pin-intake.js):
 * - frames over the byte bound are not parsed; messages and files whose fields are not what
 *   every 0x0 client writes are dropped; the largest legitimate frames still pass;
 * - each device is read at a bounded pace, so a flood is slowed, not dropped;
 * - a public PIN keeps a bounded number of people, and a bounded number of messages from each
 *   one not answered yet; what is not kept is not acknowledged (listen and the mcp engine);
 * - the MCP server's Safe Mode limits refuse before the acknowledgement, not after it.
 * Local hyperdht testnet and temporary homes only.
 */
import { createProof, pinProof } from '../src/core/pin-proof.js'
import assert from 'assert'
import fs from 'fs'
import os from 'os'
import path from 'path'
import crypto from 'crypto'
import { EventEmitter } from 'events'
import Hyperswarm from 'hyperswarm'
import createTestnet from 'hyperdht/testnet.js'
import { spawn, spawnSync } from 'child_process'
import { fileURLToPath } from 'url'
import { startAgent } from './mcp-client.mjs'
import { channelSecret } from '../src/core/channel.js'
import { parseMessage, createMessage, createFileMessage } from '../src/core/message.js'
import { RECEIVE_LIMITS, createPacer, paceIncoming } from '../src/core/receive-limits.js'

const CLI = fileURLToPath(new URL('../bin/c0x0.js', import.meta.url))
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
let failed = 0
async function test(name, fn) {
  const t = Date.now()
  try { await fn(); console.log(`  ✓ ${name} (${Date.now() - t} ms)`) } catch (e) { failed++; console.log(`  ✗ ${name}\n    ${e.stack}`) }
}

console.log('\nreceive limits')

const frame = fields => JSON.stringify({ version: '1', type: 'message', timestamp: Date.now(), ...fields })

await test('parseMessage drops frames past the bounds and keeps the largest legitimate ones', () => {
  const max = RECEIVE_LIMITS.maxContentUnits
  assert.ok(parseMessage(Buffer.from(createMessage('a'.repeat(max), 'id-12345678'))), 'longest message')
  // The most a 65,536-unit message can take once JSON-escaped (\uXXXX each).
  const worst = Buffer.from(createMessage('\u0001'.repeat(max), 'id-12345678'))
  assert.ok(worst.byteLength < RECEIVE_LIMITS.maxFrameBytes && parseMessage(worst), 'escaped worst case')
  const lone = Buffer.from(createMessage('\ud800'.repeat(max)))
  assert.ok(parseMessage(lone), 'lone surrogates')
  assert.ok(parseMessage(Buffer.from(createMessage('😀'.repeat(max / 2)))), 'astral characters')
  assert.equal(parseMessage(Buffer.from(createMessage('a'.repeat(max + 1)))), null, 'one unit too long')
  // An app's largest file (96 KiB of base64) with the longest name.
  assert.ok(parseMessage(createFileMessage('f'.repeat(255), 'image/png', 'A'.repeat(96 * 1024))), 'app file')
  for (const content of [{ a: 1 }, 7, ['x'], null, true]) assert.equal(parseMessage(frame({ content })), null, JSON.stringify(content))
  assert.equal(parseMessage(frame({})), null, 'no content')
  for (const bad of ['not json', 'null', '[]', '"x"', '{}', '{"type":"message","content":"x"}',
    '{"version":{},"type":"message","content":"x"}', '{"version":"1","type":7}', `{"version":"1","type":"${'t'.repeat(40)}"}`]) {
    assert.equal(parseMessage(Buffer.from(bad)), null, bad)
  }
  const big = Buffer.from(frame({ content: 'x', pad: 'p'.repeat(RECEIVE_LIMITS.maxFrameBytes) }))
  assert.equal(parseMessage(big), null, 'over the byte bound, even as valid JSON')
  assert.equal(parseMessage(big.toString()), null, 'as a string too')
  const t = Date.now()
  assert.equal(parseMessage(Buffer.from('['.repeat(300_000) + ']'.repeat(300_000))), null, 'deep nesting')
  assert.ok(Date.now() - t < 2000)
  for (const fields of [{ data: 7 }, { data: 'AAAA', filename: {} }, { data: 'AAAA', mimeType: ['x'] }, { data: 'AAAA', filename: 'f'.repeat(1025) }]) {
    assert.equal(parseMessage(JSON.stringify({ version: '1', type: 'file', ...fields })), null, JSON.stringify(fields).slice(0, 40))
  }
  // Other frames pass as before: each handler checks its own (hello, ack, name, push-cap, proof…).
  for (const type of ['hello', 'ack', 'name', 'push-cap', 'ping', 'something-newer']) assert.ok(parseMessage(JSON.stringify({ version: '1', type })), type)
})

await test('the pace: a burst, then a steady rate, per device; bytes too', () => {
  let now = 0
  const pacer = createPacer({ limits: { burstFrames: 10, framesPerSecond: 5, burstBytes: 1000, bytesPerSecond: 500 }, now: () => now, maxKeys: 3 })
  for (let i = 0; i < 10; i++) assert.equal(pacer.take('a', 1), 0)
  assert.equal(pacer.take('a', 1), 200, 'one past the burst waits one frame time')
  assert.equal(pacer.take('b', 1), 0, 'another device has its own')
  now += 1000
  for (let i = 0; i < 4; i++) assert.equal(pacer.take('a', 1), 0)
  assert.ok(pacer.take('a', 1) > 0)
  assert.equal(pacer.take('c', 600), 0)
  assert.ok(pacer.take('c', 600) > 0, 'bytes past the burst wait')
  assert.equal(pacer.take('e', 5000), 0, 'one frame larger than the burst is not held back for ever')
  pacer.take('d', 1)
  assert.equal(pacer.size(), 3, 'devices remembered are bounded')
})

await test('a paced connection is paused past the pace and resumed later', async () => {
  const conn = new EventEmitter()
  let paused = 0, resumed = 0
  conn.pause = () => { paused++ }
  conn.resume = () => { resumed++ }
  conn.remotePublicKey = crypto.randomBytes(32)
  const pacer = createPacer({ limits: { burstFrames: 2, framesPerSecond: 20, burstBytes: 1e6, bytesPerSecond: 1e6 } })
  paceIncoming(conn, pacer)
  paceIncoming(conn, pacer) // once only
  for (let i = 0; i < 4; i++) conn.emit('data', Buffer.from('x'))
  assert.equal(paused, 1)
  await sleep(150)
  assert.equal(resumed, 1)
})

// ---- over the network (local testnet) ----

const root = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-receive-limits-'))
const testnet = await createTestnet(3)
const bootstrap = testnet.bootstrap
const env = { ZX0_TEST_BOOTSTRAP: bootstrap.map(n => `${n.host}:${n.port}`).join(','), ZX0_WEB_CHAT: 'off', ZX0_PUBLIC_RELAYS: '', ZX0_RELAY: '', ZX0_PUSH: 'off', FORCE_COLOR: '0' }
const procs = []
const swarms = []

function cliHome(name, extra = {}) {
  const dir = path.join(root, name)
  fs.mkdirSync(dir, { recursive: true })
  const options = { env: { ...process.env, HOME: dir, USERPROFILE: dir, APPDATA: dir, ...env, ...extra } }
  delete options.env.ZX0_HOME
  const sync = (...args) => spawnSync(process.execPath, [CLI, ...args], options).stdout.toString()
  sync('init')
  const start = (...args) => {
    const p = spawn(process.execPath, [CLI, ...args], options)
    procs.push(p)
    const bg = { out: '' }
    for (const s of [p.stdout, p.stderr]) s.on('data', d => { bg.out += d })
    bg.until = async (re, ms) => { const end = Date.now() + ms; while (!re.test(bg.out) && Date.now() < end) await sleep(200); return re.test(bg.out) }
    bg.stop = () => new Promise(resolve => { p.once('exit', resolve); p.kill('SIGINT') })
    return bg
  }
  return { dir, data: path.join(dir, '.0x0'), sync, start }
}
const addressOf = out => out.match(/a#(0x0-[\d-]+)\/([0-9a-f]+)/).slice(1)
const hash = pin => crypto.createHash('sha256').update(pin).digest('hex')
const lines = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
const readJson = (file, fallback) => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback

// A device that connects to number/pin and writes raw frames; `acks` are the ids acknowledged.
async function rawPeer(number, pin) {
  const swarm = new Hyperswarm({ bootstrap })
  swarms.push(swarm)
  const conn = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no connection')), 30_000)
    swarm.on('connection', c => { c.on('error', () => {}); clearTimeout(timer); resolve(c) })
    swarm.join(channelSecret(number, pin), { server: false, client: true })
  })
  // As every 0x0 since 1.7 does, its proof of the PIN goes first: a new device without one waits
  // for the owner's decision (SEC-02), and nothing it sends would be kept.
  conn.write(createProof(pinProof(number, pin), conn))
  const acks = []
  conn.on('data', d => { try { const m = JSON.parse(d); if (m.type === 'ack') acks.push(m.id) } catch {} })
  return { swarm, conn, acks, key: swarm.keyPair.publicKey.toString('hex') }
}
const waitFor = async (check, ms) => { const end = Date.now() + ms; while (!check() && Date.now() < end) await sleep(100); return check() }
const id = (prefix, i) => `${prefix}${String(i).padStart(6, '0')}`

try {
  const owner = cliHome('owner', { ZX0_TEST_MAX_REQUESTERS: '3', ZX0_TEST_MAX_UNANSWERED: '5' })
  const [number, directPin] = addressOf(owner.sync('pin', 'new', '--label', 'direct'))
  const [, publicPin] = addressOf(owner.sync('pin', 'new', '--public', '--label', 'lobby'))
  const listen = owner.start('listen')
  assert.ok(await listen.until(/listening on/, 15_000), listen.out)
  await sleep(1500)

  let peer = null
  await test('listen: what is out of bounds is neither kept nor acknowledged; the rest is', async () => {
    peer = await rawPeer(number, directPin)
    peer.conn.write(frame({ id: id('long', 1), content: 'x'.repeat(RECEIVE_LIMITS.maxContentUnits + 1) }))
    peer.conn.write(frame({ id: id('object', 1), content: { text: 'x' } }))
    peer.conn.write(frame({ id: id('number', 1), content: 42 }))
    peer.conn.write(Buffer.alloc(2 * 1024 * 1024, 0x20)) // 2 MiB of nothing
    peer.conn.write(frame({ id: id('fine', 1), content: 'fine' }))
    assert.ok(await waitFor(() => peer.acks.includes(id('fine', 1)), 10_000), 'the valid one is acknowledged')
    await sleep(500)
    assert.deepEqual(peer.acks, [id('fine', 1)])
    const kept = lines(path.join(owner.data, 'messages', hash(directPin), 'log.jsonl'))
    assert.deepEqual(kept.map(m => m.content), ['fine'])
  })

  await test('listen: a long outbox from the known device arrives in full, at the pace', async () => {
    // The device pinned on this direct PIN by the test before.
    const { conn } = peer
    const acks = new Set()
    conn.on('data', d => { try { const m = JSON.parse(d); if (m.type === 'ack') acks.add(m.id) } catch {} })
    const n = RECEIVE_LIMITS.burstFrames + 60 // 3 s past the burst
    const started = Date.now()
    for (let i = 0; i < n; i++) conn.write(frame({ id: id('burst', i), content: `m${i}` }))
    assert.ok(await waitFor(() => acks.size === n, 30_000), `acked ${acks.size} of ${n}`)
    const took = Date.now() - started
    assert.ok(took >= 2000, `paced: took ${took} ms`)
    conn.destroy()
  })

  await test('listen: a public PIN keeps a bounded number of people and leaves no trace of the rest', async () => {
    const peers = []
    for (let i = 0; i < 5; i++) {
      const peer = await rawPeer(number, publicPin)
      peer.conn.write(frame({ id: id(`hi${i}x`, i), content: `hello ${i}` }))
      peers.push(peer)
      await sleep(300)
    }
    await waitFor(() => peers.filter(p => p.acks.length).length >= 3, 10_000)
    await sleep(1000)
    assert.deepEqual(peers.map(p => p.acks.length), [1, 1, 1, 0, 0])
    const topic = channelSecret(number, publicPin).toString('hex')
    const kept = Object.keys(readJson(path.join(owner.data, 'trust.json'), {})).filter(k => k.startsWith(`${topic}:`))
    assert.equal(kept.length, 3, 'trust records only for those let in')
    const threads = fs.readdirSync(path.join(owner.data, 'messages', hash(publicPin)))
    assert.equal(threads.length, 3)
    for (const p of peers.slice(3)) assert.ok(!threads.includes(p.key.slice(0, 16)))

    // Unanswered: five kept, the rest not acknowledged; once allowed (answered), more are kept.
    const first = peers[0]
    for (let i = 0; i < 6; i++) first.conn.write(frame({ id: id('more', i), content: `more ${i}` }))
    await waitFor(() => first.acks.length >= 5, 10_000)
    await sleep(1000)
    assert.equal(first.acks.length, 5, `acks: ${first.acks}`)
    const trust = readJson(path.join(owner.data, 'trust.json'), {})
    trust[`${topic}:${first.key}`].consent = 'allowed'
    fs.writeFileSync(path.join(owner.data, 'trust.json'), JSON.stringify(trust))
    first.conn.write(frame({ id: id('later', 1), content: 'after the answer' }))
    assert.ok(await waitFor(() => first.acks.includes(id('later', 1)), 10_000), 'kept once answered')
    for (const p of peers) p.conn.destroy()
  })

  if (failed) console.log(listen.out)
  await listen.stop()

  await test('mcp: a public PIN keeps a bounded number of people; what is not kept is not acknowledged', async () => {
    const agent = await startAgent('limits', { home: path.join(root, 'mcp-home'), env: { ...env, ZX0_TEST_MAX_REQUESTERS: '2', ZX0_TEST_MAX_UNANSWERED: '3' } })
    try {
      const pin = await agent.call('create_pin', { public: true })
      const [num, value] = addressOf(pin.address)
      const peers = []
      for (let i = 0; i < 3; i++) {
        const peer = await rawPeer(num, value)
        peer.conn.write(frame({ id: id(`mcp${i}x`, i), content: `hello ${i}` }))
        peers.push(peer)
        await sleep(300)
      }
      await waitFor(() => peers.filter(p => p.acks.length).length >= 2, 10_000)
      await sleep(1000)
      assert.deepEqual(peers.map(p => p.acks.length), [1, 1, 0])
      for (let i = 0; i < 4; i++) peers[0].conn.write(frame({ id: id('mcpmore', i), content: `more ${i}` }))
      await waitFor(() => peers[0].acks.length >= 3, 10_000)
      await sleep(1000)
      assert.equal(peers[0].acks.length, 3)
      for (const p of peers) p.conn.destroy()
    } finally {
      await agent.stop()
    }
  })

  await test('mcp: the inbox is bounded outside Safe Mode too; what does not fit is not acknowledged and arrives later', async () => {
    const agent = await startAgent('inbox', { home: path.join(root, 'inbox-home'), env: { ...env, ZX0_TEST_MAX_INBOX: '5' } })
    try {
      const pin = await agent.call('create_pin', {})
      const [num, value] = addressOf(pin.address)
      const peer = await rawPeer(num, value)
      for (let i = 0; i < 8; i++) peer.conn.write(frame({ id: id('inbox', i), content: `m${i}` }))
      await waitFor(() => peer.acks.length >= 5, 10_000)
      await sleep(1500)
      assert.deepEqual(peer.acks, [0, 1, 2, 3, 4].map(i => id('inbox', i)))
      assert.deepEqual((await agent.call('check_inbox', {})).messages.map(m => m.content), ['m0', 'm1', 'm2', 'm3', 'm4'])
      // The sender still has the rest (never acknowledged) and sends it again: now there is room.
      for (let i = 5; i < 8; i++) peer.conn.write(frame({ id: id('inbox', i), content: `m${i}` }))
      await waitFor(() => peer.acks.length >= 8, 10_000)
      assert.deepEqual((await agent.call('check_inbox', {})).messages.map(m => m.content), ['m5', 'm6', 'm7'])
      peer.conn.destroy()
    } finally {
      await agent.stop()
    }
  })

  await test('mcp --safe: messages past the rate limit are not acknowledged', async () => {
    const agent = await startAgent('safe', { home: path.join(root, 'safe-home'), args: ['--safe'], env })
    try {
      const pin = await agent.call('create_pin', {})
      const [num, value] = addressOf(pin.address)
      const peer = await rawPeer(num, value)
      for (let i = 0; i < 40; i++) peer.conn.write(frame({ id: id('safe', i), content: `s${i}` }))
      await waitFor(() => peer.acks.length >= 30, 10_000)
      await sleep(1500)
      assert.equal(peer.acks.length, 30, `acks ${peer.acks.length}`)
      const got = await agent.call('check_inbox', {})
      const messages = got.messages
      assert.equal(messages.length, 30)
      peer.conn.destroy()
    } finally {
      await agent.stop()
    }
  })
} finally {
  for (const p of procs) p.kill('SIGKILL')
  for (const s of swarms) await s.destroy().catch(() => {})
  await testnet.destroy()
  fs.rmSync(root, { recursive: true, force: true })
}

if (failed) {
  console.log(`\n${failed} failed`)
  process.exit(1)
}
console.log('receive limits: ok')
process.exit(0)
