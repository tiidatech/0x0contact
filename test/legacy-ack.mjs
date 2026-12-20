/**
 * ADR 0010: delivery receipts on legacy (v1) chats, end to end over real Hyperswarm on a
 * local hyperdht testnet (no public network). Two `c0x0 mcp` agents exchange messages and
 * see "delivered"; raw Hyperswarm peers stand in for a receiver whose ACK is lost, a sender
 * that resends after a reconnect, and an older client that never says hello.
 */

import assert from 'assert'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import Hyperswarm from 'hyperswarm'
import createTestnet from 'hyperdht/testnet.js'
import { channelSecret } from '../src/core/channel.js'
import { createAck, createHello } from '../src/core/legacy-ack.js'
import { createProof, pinProof } from '../src/core/pin-proof.js'
import { startAgent } from './mcp-client.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))

// The public repository has only the CLI: checks against the app, relay or web chat sources run here alone.
const monorepo = fs.existsSync(path.join(here, '../../mobile/android/worklet'))
const testnet = await createTestnet(3)
const env = { ZX0_TEST_BOOTSTRAP: testnet.bootstrap.map(n => `${n.host}:${n.port}`).join(',') }
const cleanup = []
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

let passed = 0
let failed = 0
async function test(name, fn) {
  try {
    await fn()
    console.log(`  ✓ ${name}`)
    passed++
  } catch (e) {
    console.log(`  ✗ ${name}`)
    console.log(`    ${e.stack || e.message}`)
    failed++
  }
}

async function ok(agent, tool, args) {
  const result = await agent.call(tool, args)
  if (result.error) throw new Error(`${tool}: ${result.error}`)
  return result
}

async function waitFor(check, ms = 20_000, what = 'condition') {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (check()) return
    await sleep(50)
  }
  throw new Error(`timed out waiting for ${what}`)
}

// A raw peer on a channel topic. `server`: it holds the PIN (an agent sends to it);
// otherwise it connects to an agent's PIN. Records every frame it receives. With `proof` it
// proves the PIN first, as 0x0 does (a new device on a long PIN must).
async function rawPeer(topic, { server, hello = true, ack = true, keyPair, proof } = {}) {
  const swarm = new Hyperswarm({ bootstrap: testnet.bootstrap, ...(keyPair ? { keyPair } : {}) })
  const frames = []
  const conns = []
  swarm.on('connection', conn => {
    conn.on('error', () => {})
    conns.push(conn)
    if (proof) conn.write(createProof(proof, conn))
    if (hello) conn.write(createHello())
    conn.on('data', data => {
      let frame
      try { frame = JSON.parse(data.toString()) } catch { return }
      frames.push(frame)
      if (ack && frame.type === 'message' && frame.id) conn.write(createAck(frame.id))
    })
  })
  const discovery = swarm.join(topic, { server, client: !server })
  if (server) await discovery.flushed()
  const peer = {
    swarm, frames, conns, keyPair: swarm.keyPair,
    messages: () => frames.filter(f => f.type === 'message'),
    live: () => conns.filter(c => !c.destroyed),
    close: () => swarm.destroy()
  }
  cleanup.push(peer.close)
  return peer
}

const queueOf = agent => {
  const file = path.join(agent.home, '.0x0', 'queue.jsonl')
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
}

const [human, bot] = await Promise.all([startAgent('ack-human', { env }), startAgent('ack-bot', { env })])
cleanup.push(() => human.stop(), () => bot.stop())

console.log('\nLegacy delivery receipts (ADR 0010, local testnet)')

try {
  const humanNumber = (await ok(human, 'whoami')).number
  const botNumber = (await ok(bot, 'whoami')).number

  await test('two agents: the sender sees "delivered" in both directions, stored once', async () => {
    const pin = await ok(human, 'create_pin', { label: 'ack test' })
    const waiting = ok(human, 'wait_for_message', { timeout_seconds: 60 })
    const sent = await ok(bot, 'send_message', { to: pin.address, content: 'deploy?', wait_seconds: 30 })
    assert.strictEqual(sent.status, 'delivered')
    const got = (await waiting).messages
    assert.deepStrictEqual(got.map(m => m.content), ['deploy?'])

    const answer = ok(bot, 'wait_for_message', { from: pin.address, timeout_seconds: 60 })
    const reply = await ok(human, 'send_message', { pin: pin.pin, content: 'yes', wait_seconds: 30 })
    assert.strictEqual(reply.status, 'delivered')
    assert.deepStrictEqual((await answer).messages.map(m => m.content), ['yes'])

    const botHistory = await ok(bot, 'read_messages', { to: pin.address })
    assert.deepStrictEqual(botHistory.messages.map(m => [m.from, m.content, m.status]), [['me', 'deploy?', undefined], ['peer', 'yes', undefined]])
    const humanHistory = await ok(human, 'read_messages', { pin: pin.pin })
    assert.deepStrictEqual(humanHistory.messages.map(m => [m.from, m.content]), [['peer', 'deploy?'], ['me', 'yes']])
    assert.strictEqual(queueOf(bot).length, 0)
    assert.strictEqual(queueOf(human).length, 0)
  })

  await test('a resend after a reconnect (same id) is ACKed again but stored once', async () => {
    const pin = await ok(human, 'create_pin', { label: 'dedup' })
    const topic = channelSecret(humanNumber, pin.pin)
    const first = await rawPeer(topic, { server: false, proof: pinProof(humanNumber, pin.pin) })
    await waitFor(() => first.live().length > 0, 20_000, 'raw sender to connect')
    const frame = JSON.stringify({ version: '1', type: 'message', id: 'resend-0001', content: 'only once', timestamp: Date.now() })
    first.live()[0].write(frame)
    await waitFor(() => first.frames.some(f => f.type === 'ack' && f.id === 'resend-0001'), 20_000, 'first ACK')
    const keyPair = first.keyPair
    await first.close()

    // Same device (same key) reconnects and sends the same frame again, as after a lost ACK.
    const second = await rawPeer(topic, { server: false, keyPair })
    await waitFor(() => second.live().length > 0, 20_000, 'raw sender to reconnect')
    second.live()[0].write(frame)
    await waitFor(() => second.frames.some(f => f.type === 'ack' && f.id === 'resend-0001'), 20_000, 'second ACK')
    assert.ok(second.frames.some(f => f.type === 'hello' && f.features.includes('ack')), 'the agent says hello')

    const history = await ok(human, 'read_messages', { pin: pin.pin })
    assert.deepStrictEqual(history.messages.map(m => m.content), ['only once'])
    const inbox = await ok(human, 'check_inbox')
    assert.strictEqual(inbox.messages.filter(m => m.content === 'only once').length, 1)
    await second.close()
  })

  await test('a message whose ACK was lost is resent with the same id and then delivered', async () => {
    const pinValue = 'a1c2e3'
    const topic = channelSecret('0x0-555-0000-0001', pinValue)
    const address = `https://0x0.contact/a#0x0-555-0000-0001/${pinValue}`
    // Receiver that says hello but drops the first connection instead of ACKing.
    const dropper = await rawPeer(topic, { server: true, ack: false })
    const sent = await ok(bot, 'send_message', { to: address, content: 'are you there?', wait_seconds: 3 })
    assert.strictEqual(sent.status, 'sent', 'written, not yet acknowledged')
    await waitFor(() => dropper.messages().length === 1, 20_000, 'first copy')
    const id = dropper.messages()[0].id
    assert.ok(id)
    assert.strictEqual(queueOf(bot).filter(i => i.id === id).length, 1, 'still in the outbox')
    const pending = await ok(bot, 'read_messages', { to: address })
    assert.deepStrictEqual(pending.messages.map(m => [m.content, m.status]), [['are you there?', 'queued']])
    const keyPair = dropper.keyPair
    await dropper.close()

    // The receiver comes back (same key) and ACKs this time.
    const receiver = await rawPeer(topic, { server: true, keyPair })
    await waitFor(() => receiver.messages().length > 0, 60_000, 'resend')
    assert.deepStrictEqual(receiver.messages().map(m => [m.id, m.content]), [[id, 'are you there?']])
    await waitFor(() => queueOf(bot).every(i => i.id !== id), 20_000, 'outbox to empty')
    const history = await ok(bot, 'read_messages', { to: address })
    assert.deepStrictEqual(history.messages.map(m => [m.content, m.status]), [['are you there?', undefined]])
    await receiver.close()
  })

  await test('an older peer (no hello, no ACK) still gets the message, once, and is not resent to', async () => {
    const pinValue = 'b0b0b0'
    const topic = channelSecret('0x0-555-0000-0002', pinValue)
    const address = `0x0://0x0-555-0000-0002/${pinValue}`
    const old = await rawPeer(topic, { server: true, hello: false, ack: false })
    const sent = await ok(bot, 'send_message', { to: address, content: 'hi old client', wait_seconds: 10 })
    assert.strictEqual(sent.status, 'sent')
    assert.deepStrictEqual(old.messages().map(m => m.content), ['hi old client'])
    assert.strictEqual(queueOf(bot).filter(i => i.content === 'hi old client').length, 0, 'treated as delivered once written')
    const second = await ok(bot, 'send_message', { to: address, content: 'and again', wait_seconds: 5 })
    assert.strictEqual(second.status, 'sent')
    await sleep(4000)
    assert.deepStrictEqual(old.messages().map(m => m.content), ['hi old client', 'and again'], 'no resends')
    assert.ok(!old.frames.some(f => f.type === 'ack'), 'nothing it did not ask for besides hello')
    await old.close()
  })

  if (monorepo) await test('the worklet and CLI share the same legacy-ack module', () => {
    const cli = fs.readFileSync(path.join(here, '../src/core/legacy-ack.js'), 'utf8')
    const worklet = fs.readFileSync(path.join(here, '../../mobile/android/worklet/core/legacy-ack.js'), 'utf8')
    assert.strictEqual(cli, worklet, 'cli/src/core/legacy-ack.js must equal mobile/android/worklet/core/legacy-ack.js')
  })

  void botNumber
} finally {
  for (const fn of cleanup.reverse()) await Promise.resolve().then(fn).catch(() => {})
  await testnet.destroy()
}

console.log(`\nLegacy delivery receipts: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
