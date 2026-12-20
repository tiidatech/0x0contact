/**
 * The PIN proof on direct connections (ADR 0014, ADR 0012): a device new on a channel is pinned
 * only when it proved that it knows a long PIN; one that did not waits for a decision; a false
 * proof is closed. Known devices are let in as before. Directly on a short PIN the first device
 * is still pinned, as unverified. Local hyperdht testnet and temporary homes only.
 */
import assert from 'assert'
import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawn } from 'child_process'
import { fileURLToPath } from 'url'
import Hyperswarm from 'hyperswarm'
import DHT from 'hyperdht'
import createTestnet from 'hyperdht/testnet.js'
import { channelSecret } from '../src/core/channel.js'
import { createAck, createHello } from '../src/core/legacy-ack.js'
import { createMessage } from '../src/core/message.js'
import { createNameFrame } from '../src/core/peer-name.js'
import { createProof, pinProof } from '../src/core/pin-proof.js'
import { startAgent } from './mcp-client.mjs'

const BIN = fileURLToPath(new URL('../bin/c0x0.js', import.meta.url))
const root = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-proof-direct-'))
const testnet = await createTestnet(3)
const env = { ZX0_TEST_BOOTSTRAP: testnet.bootstrap.map(n => `${n.host}:${n.port}`).join(','), ZX0_WEB_CHAT: 'off' }
const cleanup = []
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

let passed = 0
let failed = 0
async function test(name, fn) {
  const t = Date.now()
  try {
    await fn()
    console.log(`  ✓ ${name} (${Date.now() - t} ms)`)
    passed++
  } catch (e) {
    console.log(`  ✗ ${name}\n    ${e.stack || e.message}`)
    failed++
  }
}

async function waitFor(check, what, ms = 30_000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const value = await check()
    if (value) return value
    await sleep(50)
  }
  throw new Error(`timed out waiting for ${what}`)
}

async function ok(agent, tool, args) {
  const result = await agent.call(tool, args)
  if (result.error) throw new Error(`${tool}: ${result.error}`)
  return result
}

function start(home, ...args) {
  const child = spawn(process.execPath, [BIN, '--home', home, ...args], { env: { ...process.env, ...env } })
  const result = { child, out: '' }
  child.stdout.on('data', d => { result.out += d })
  child.stderr.on('data', d => { result.out += d })
  result.done = new Promise(resolve => child.on('close', code => { result.code = code; resolve(result) }))
  cleanup.push(() => child.kill())
  return result
}
const run = (home, ...args) => start(home, ...args).done

// A raw device on a topic. Records every frame it is sent and how its connections went.
//   mode 'proof':  proves the PIN first, then hello, (name) and `texts`, all at once
//        'hello':  hello and `texts`, no proof (as versions up to 1.6)
//        'silent': says nothing at all
//        'forged': a proof frame with a made-up MAC, then hello and `texts`
//        'replay': `frame` (a proof from another connection), then hello and `texts`
//        'echo':   sends the first frame it gets back, then hello and `texts`
//        'late':   as 1.7 to 1.9.5 and the apps from build 21: nothing until the other side's
//                  first frame came (it let us in), then its proof, hello and `texts`
// It acks messages, and asks again (as a client) until it has been let in.
async function device(topic, { server = false, keyPair, mode = 'proof', proof, texts = [], name, frame } = {}) {
  const swarm = new Hyperswarm({ bootstrap: testnet.bootstrap, ...(keyPair ? { keyPair } : {}) })
  const d = { keyPair: swarm.keyPair, key: swarm.keyPair.publicKey.toString('hex'), frames: [], conns: [], sentProofs: [] }
  swarm.on('connection', conn => {
    const record = { conn, frames: [], closedAt: null, openedAt: Date.now() }
    d.conns.push(record)
    conn.on('error', () => {})
    conn.on('close', () => { record.closedAt = Date.now() })
    const talk = () => {
      conn.write(createHello())
      if (name) conn.write(createNameFrame(name))
      for (const text of texts) conn.write(createMessage(text, `id-${crypto.createHash('sha256').update(text).digest('hex').slice(0, 16)}`))
    }
    const prove = () => {
      const p = createProof(proof, conn)
      d.sentProofs.push(p)
      conn.write(p)
    }
    let first = true
    conn.on('data', data => {
      const f = JSON.parse(data.toString())
      d.frames.push(f)
      record.frames.push(f)
      if (f.type === 'message' && f.id) conn.write(createAck(f.id))
      if (first) {
        first = false
        if (mode === 'echo') { conn.write(data); talk() }
        if (mode === 'late') { prove(); talk() }
      }
    })
    if (mode === 'proof') { prove(); talk() }
    if (mode === 'hello') talk()
    if (mode === 'forged') { conn.write(JSON.stringify({ version: '1', type: 'proof', mac: crypto.randomBytes(32).toString('hex') })); talk() }
    if (mode === 'replay') { conn.write(frame); talk() }
  })
  const discovery = swarm.join(topic, { server, client: !server })
  await discovery.flushed()
  const again = setInterval(() => {
    if (!server && !d.conns.some(c => !c.closedAt)) discovery.refresh({ client: true, server: false }).catch(() => {})
  }, 1500)
  d.close = () => { clearInterval(again); return swarm.destroy() }
  d.kinds = () => d.frames.map(f => f.type)
  d.texts = () => d.frames.filter(f => f.type === 'message').map(f => f.content)
  cleanup.push(() => d.close())
  return d
}

const trustOf = (home, topic) => {
  const file = path.join(home, '.0x0', 'trust.json')
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8'))[topic.toString('hex')] : undefined
}
const longPin = () => crypto.randomBytes(8).toString('hex')

console.log('\nPIN proof on direct connections (ADR 0014)')

try {
  const agent = await startAgent('owner', { env })
  cleanup.push(() => agent.stop())
  const { number } = await ok(agent, 'whoami')
  const newPin = async label => {
    const { pin } = await ok(agent, 'create_pin', { label })
    assert.strictEqual(pin.length, 16)
    return { pin, topic: channelSecret(number, pin), proof: pinProof(number, pin) }
  }
  const messagesOn = async pin => (await ok(agent, 'read_messages', { pin })).messages?.map(m => m.content) ?? []
  const waitingOn = async pin => (await ok(agent, 'whoami')).waiting_devices?.filter(w => w.pin === pin) ?? []

  await test('a new device that proves the PIN is pinned (pin_proof "proved"); the known one needs no proof later', async () => {
    const { pin, topic, proof } = await newPin('proved')
    const ann = await device(topic, { proof, texts: ['hi with proof'] })
    const got = await ok(agent, 'wait_for_message', { pin, timeout_seconds: 30 })
    assert.deepStrictEqual(got.messages.map(m => [m.content, m.sender.key, m.sender.pin_proof, m.sender.identity_verified]), [['hi with proof', ann.key, 'proved', true]])
    assert.strictEqual(trustOf(agent.home, topic).how, 'proof')
    // Our proof came first, then hello and the rest.
    await waitFor(() => ann.frames.length >= 2, 'what the owner says')
    assert.strictEqual(ann.frames[0].type, 'proof', JSON.stringify(ann.kinds()))
    await ann.close()
    // The same device again, now as a version without the proof: let in as the known device.
    const again = await device(topic, { keyPair: ann.keyPair, mode: 'hello', texts: ['known, no proof'] })
    const back = await ok(agent, 'wait_for_message', { pin, timeout_seconds: 30 })
    assert.deepStrictEqual(back.messages.map(m => [m.content, m.sender.pin_proof]), [['known, no proof', 'proved']])
    await waitFor(() => again.kinds().includes('ack'), 'its receipt')
    await again.close()
  })

  await test('a device pinned before devices proved the PIN counts as proved once it proves it', async () => {
    const { pin, topic, proof } = await newPin('upgraded')
    const ann = await device(topic, { proof, texts: ['first'] })
    await ok(agent, 'wait_for_message', { pin, timeout_seconds: 30 })
    await ann.close()
    // As a record written by 1.9.5 or older: no `how`.
    const file = path.join(agent.home, '.0x0', 'trust.json')
    const records = JSON.parse(fs.readFileSync(file, 'utf8'))
    delete records[topic.toString('hex')].how
    fs.writeFileSync(file, JSON.stringify(records))
    // Without a proof it stays unverified...
    const old = await device(topic, { keyPair: ann.keyPair, mode: 'hello', texts: ['no proof yet'] })
    const a = await ok(agent, 'wait_for_message', { pin, timeout_seconds: 30 })
    assert.deepStrictEqual(a.messages.map(m => [m.content, m.sender.pin_proof]), [['no proof yet', 'unverified']])
    await old.close()
    // ...and once it proves the PIN, it is proved from then on.
    const now = await device(topic, { keyPair: ann.keyPair, proof, texts: ['with proof'] })
    const b = await ok(agent, 'wait_for_message', { pin, timeout_seconds: 30 })
    assert.deepStrictEqual(b.messages.map(m => [m.content, m.sender.pin_proof]), [['with proof', 'proved']])
    assert.strictEqual(trustOf(agent.home, topic).how, 'proof')
    await now.close()
  })

  await test('a new device without a proof (hello first) waits: nothing stored, nothing acked; allowed with set_consent', async () => {
    const { pin, topic } = await newPin('old')
    const old = await device(topic, { mode: 'hello', texts: ['from an old one'] })
    const told = await ok(agent, 'wait_for_message', { pin, timeout_seconds: 30 })
    assert.deepStrictEqual(told.messages, [])
    const [entry] = told.waiting_devices
    assert.strictEqual(entry.key, old.key)
    assert.ok(entry.first_contact, 'said to be a first contact')
    await sleep(500)
    assert.deepStrictEqual(old.kinds().filter(k => k !== 'proof'), [], 'no hello, no name, no ack')
    assert.ok(old.conns.every(c => c.frames.filter(f => f.type === 'proof').length <= 1), 'one proof per connection')
    assert.deepStrictEqual(await messagesOn(pin), [])
    assert.strictEqual(trustOf(agent.home, topic).key, undefined, 'not pinned')
    assert.strictEqual(trustOf(agent.home, topic).rejected.key, old.key)
    assert.deepStrictEqual(await ok(agent, 'set_consent', { pin, key: old.key, consent: 'allowed' }), { consent: 'allowed', key: old.key })
    const got = await ok(agent, 'wait_for_message', { pin, timeout_seconds: 40 })
    assert.deepStrictEqual(got.messages.map(m => [m.content, m.sender.pin_proof]), [['from an old one', 'owner_allowed']])
    assert.strictEqual(trustOf(agent.home, topic).how, 'owner')
    await old.close()
  })

  await test('a silent new device waits once the 5 s are up, and got nothing but our proof', async () => {
    const { pin, topic } = await newPin('silent')
    const silent = await device(topic, { mode: 'silent' })
    await waitFor(() => silent.conns.length, 'a connection')
    const opened = silent.conns[0].openedAt
    const [entry] = await waitFor(() => waitingOn(pin).then(w => w.length && w), 'the silent device to wait', 20_000)
    assert.strictEqual(entry.key, silent.key)
    assert.ok(Date.now() - opened >= 4_500, 'only after the proof timeout')
    await sleep(300)
    assert.ok(silent.conns[0].closedAt, 'closed')
    assert.deepStrictEqual(silent.conns[0].frames.map(f => f.type), ['proof'])
    await silent.close()
  })

  for (const [mode, what] of [['forged', 'a made-up proof'], ['replay', 'a proof from another connection'], ['echo', 'our own proof sent back']]) {
    await test(`${what}: closed at once, never pinned, never waiting`, async () => {
      const { pin, topic, proof } = await newPin(mode)
      let frame
      if (mode === 'replay') {
        // A valid proof, made for another connection to the same PIN (that device is let in).
        const honest = await device(topic, { proof, texts: ['honest'] })
        await waitFor(() => honest.sentProofs.length, 'the honest proof')
        frame = honest.sentProofs[0]
        await ok(agent, 'wait_for_message', { pin, timeout_seconds: 30 })
        await honest.close()
        assert.strictEqual(trustOf(agent.home, topic).key, honest.key)
      }
      const bad = await device(topic, { mode, frame, texts: ['SPOOF'] })
      await waitFor(() => bad.conns.length && bad.conns[0].closedAt, 'the connection to be closed', 20_000)
      assert.ok(bad.conns[0].closedAt - bad.conns[0].openedAt < 4_000, 'closed before any timeout')
      await sleep(1500)
      assert.deepStrictEqual(bad.kinds().filter(k => k !== 'proof'), [])
      assert.deepStrictEqual(await waitingOn(pin), [])
      const record = trustOf(agent.home, topic)
      assert.notStrictEqual(record?.key, bad.key)
      assert.strictEqual(record?.rejected, undefined)
      assert.ok(!(await messagesOn(pin)).includes('SPOOF'))
      await bad.close()
    })
  }

  await test('proof, hello, name and messages in one burst are all taken, in order', async () => {
    const { pin, topic, proof } = await newPin('burst')
    const quick = await device(topic, { proof, name: 'burst bot', texts: ['one', 'two', 'three'] })
    const seen = []
    while (seen.length < 3) seen.push(...(await ok(agent, 'wait_for_message', { pin, timeout_seconds: 30 })).messages)
    assert.deepStrictEqual(seen.map(m => m.content), ['one', 'two', 'three'])
    assert.strictEqual(seen[0].sender.claimed_name, 'burst bot')
    await waitFor(() => quick.kinds().filter(k => k === 'ack').length === 3, `three acks (${quick.kinds()})`)
    await quick.close()
  })

  await test('two connections from the same new device at once: one pin, nothing left waiting', async () => {
    const { pin, topic, proof } = await newPin('twice')
    const keyPair = DHT.keyPair(crypto.randomBytes(32))
    const [a, b] = await Promise.all([device(topic, { keyPair, proof, texts: ['first'] }), device(topic, { keyPair, proof, texts: ['second'] })])
    const seen = []
    while (seen.length < 2) seen.push(...(await ok(agent, 'wait_for_message', { pin, timeout_seconds: 30 })).messages)
    assert.deepStrictEqual(seen.map(m => m.content).sort(), ['first', 'second'])
    const record = trustOf(agent.home, topic)
    assert.strictEqual(record.key, a.key)
    assert.strictEqual(record.rejected, undefined)
    assert.deepStrictEqual(await waitingOn(pin), [])
    await a.close()
    await b.close()
  })

  await test('a device that proves only after it let us in (1.7 to 1.9.5, apps from build 21) gets in', async () => {
    const { pin, topic, proof } = await newPin('late')
    const late = await device(topic, { mode: 'late', proof, texts: ['late proof'] })
    const got = await ok(agent, 'wait_for_message', { pin, timeout_seconds: 30 })
    assert.deepStrictEqual(got.messages.map(m => [m.content, m.sender.pin_proof]), [['late proof', 'proved']])
    await late.close()
  })

  await test('new to new, both ways at once: no deadlock, each pins the other with a proof', async () => {
    const other = await startAgent('other', { env })
    cleanup.push(() => other.stop())
    const mine = await ok(agent, 'create_pin', { label: 'other' })
    const theirs = await ok(other, 'create_pin', { label: 'owner' })
    const [a, b] = await Promise.all([
      ok(other, 'send_message', { to: mine.address, content: 'to owner', wait_seconds: 30 }),
      ok(agent, 'send_message', { to: theirs.address, content: 'to other', wait_seconds: 30 })
    ])
    assert.deepStrictEqual([a.status, b.status], ['delivered', 'delivered'])
    const got = await ok(agent, 'wait_for_message', { pin: mine.pin, timeout_seconds: 20 })
    assert.deepStrictEqual(got.messages.map(m => [m.content, m.sender.pin_proof]), [['to owner', 'proved']])
    const back = await ok(other, 'wait_for_message', { pin: theirs.pin, timeout_seconds: 20 })
    assert.deepStrictEqual(back.messages.map(m => [m.content, m.sender.pin_proof]), [['to other', 'proved']])
    await other.stop()
  })

  // The other side: whoever answers on someone else's address must prove it too.
  const home = path.join(root, 'visitor')
  fs.mkdirSync(home)
  assert.strictEqual((await run(home, 'init')).code, 0)
  const someone = n => `0x0-555-7777-00${n}`
  const visitorTrust = topic => {
    const file = path.join(home, 'trust.json')
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8'))[topic.toString('hex')] : undefined
  }

  await test('send: an owner that does not prove the PIN gets nothing; the message is not sent', async () => {
    const pin = longPin()
    const topic = channelSecret(someone(10), pin)
    const fake = await device(topic, { server: true, mode: 'hello' })
    const result = await run(home, 'send', someone(10), pin, 'for the owner only')
    assert.strictEqual(result.code, 1, result.out)
    assert.match(result.out, /did not prove it knows the PIN/)
    assert.ok(fake.conns.length >= 1, 'it did connect')
    assert.deepStrictEqual(fake.kinds().filter(k => k !== 'proof'), [])
    assert.strictEqual(visitorTrust(topic).key, undefined)
    await fake.close()
  })

  await test('send: an owner that proves the PIN is pinned and gets the message', async () => {
    const pin = longPin()
    const topic = channelSecret(someone(11), pin)
    const real = await device(topic, { server: true, proof: pinProof(someone(11), pin) })
    const result = await run(home, 'send', someone(11), pin, 'hello owner')
    assert.strictEqual(result.code, 0, result.out)
    assert.deepStrictEqual(real.texts(), ['hello owner'])
    assert.strictEqual(visitorTrust(topic).how, 'proof')
    await real.close()
  })

  await test('send: an owner like 1.9.5 (its proof only after it let us in) gets the message', async () => {
    const pin = longPin()
    const topic = channelSecret(someone(12), pin)
    const real = await device(topic, { server: true, mode: 'late', proof: pinProof(someone(12), pin) })
    const result = await run(home, 'send', someone(12), pin, 'hello late owner')
    assert.strictEqual(result.code, 0, result.out)
    assert.deepStrictEqual(real.texts(), ['hello late owner'])
    await real.close()
  })

  await test('send: directly on a short PIN the first owner is pinned without a proof, as unverified', async () => {
    const topic = channelSecret(someone(13), 'a1b2c3')
    const old = await device(topic, { server: true, mode: 'hello' })
    const result = await run(home, 'send', someone(13), 'a1b2c3', 'short pin')
    assert.strictEqual(result.code, 0, result.out)
    assert.deepStrictEqual(old.texts(), ['short pin'])
    assert.strictEqual(visitorTrust(topic).how, 'tofu-short')
    await old.close()
  })
} finally {
  for (const fn of cleanup.reverse()) await Promise.resolve().then(fn).catch(() => {})
  await testnet.destroy()
  fs.rmSync(root, { recursive: true, force: true })
}

console.log(`\nPIN proof on direct connections: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
