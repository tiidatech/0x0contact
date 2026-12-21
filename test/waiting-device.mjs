/**
 * ADR 0012 addendum: another device than the known one on a direct PIN or an address gets
 * nothing and cannot get in the way, the agent is told that it waits (never what it said), and
 * exactly that device can be let in. Local hyperdht testnet and a local signaling stand-in;
 * the web chat visitor is the page's own client code (webchat/src/client.mjs).
 */

import assert from 'assert'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawn } from 'child_process'
import { registerHooks } from 'module'
import { fileURLToPath } from 'url'
import Hyperswarm from 'hyperswarm'
import createTestnet from 'hyperdht/testnet.js'
import { WebSocketServer } from 'ws'
import { channelSecret } from '../src/core/channel.js'
import { resolveRequesterRef } from '../src/core/contact-ref.js'
import { createAck, createHello } from '../src/core/legacy-ack.js'
import { createMessage } from '../src/core/message.js'
import { hashPin } from '../src/core/pin.js'
import { createProof, pinProof } from '../src/core/pin-proof.js'
import { startAgent } from './mcp-client.mjs'

const BIN = fileURLToPath(new URL('../bin/c0x0.js', import.meta.url))
const root = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-waiting-'))
const testnet = await createTestnet(3)
const env = { ZX0_TEST_BOOTSTRAP: testnet.bootstrap.map(n => `${n.host}:${n.port}`).join(','), ZX0_WEB_CHAT: 'off' }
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

// A raw device on a topic; records what it is sent and says `text` whenever it connects.
// A client asks again until it has been let in, like the apps do. With `proof` (pinProof of the
// address) it first proves that it knows the PIN, as 0x0 does; without, it is like a version
// up to 1.6. The proofs it is sent are not recorded (each side's goes first, swarm.js).
async function device(topic, { server = false, keyPair, text = 'SPOOF-CONTENT', proof } = {}) {
  const swarm = new Hyperswarm({ bootstrap: testnet.bootstrap, ...(keyPair ? { keyPair } : {}) })
  const d = { keyPair: swarm.keyPair, key: swarm.keyPair.publicKey.toString('hex'), frames: [], opened: 0, live: null }
  swarm.on('connection', conn => {
    d.opened++
    d.live = conn
    conn.on('error', () => {})
    conn.on('close', () => { if (d.live === conn) d.live = null })
    if (proof) conn.write(createProof(proof, conn))
    conn.write(createHello())
    if (text) conn.write(createMessage(text))
    conn.on('data', data => {
      const frame = JSON.parse(data.toString())
      if (frame.type === 'proof') return
      d.frames.push(frame)
      if (frame.type === 'message' && frame.id) conn.write(createAck(frame.id))
    })
  })
  const discovery = swarm.join(topic, { server, client: !server })
  await discovery.flushed()
  const again = setInterval(() => { if (!server && !d.frames.length) discovery.refresh({ client: true, server: false }).catch(() => {}) }, 1500)
  d.texts = () => d.frames.filter(f => f.type === 'message').map(f => f.content)
  d.close = () => { clearInterval(again); return swarm.destroy() }
  cleanup.push(() => d.close())
  return d
}

console.log('\nWaiting devices (ADR 0012 addendum)')

try {
  const agent = await startAgent('waiting', { env })
  cleanup.push(() => agent.stop())
  const { number } = await ok(agent, 'whoami')

  await test('my PIN: a second device cannot block the known one; the agent learns of it once, without content', async () => {
    const { pin } = await ok(agent, 'create_pin', { label: 'ann' })
    const topic = channelSecret(number, pin)
    const ann = await device(topic, { text: 'hi from ann', proof: pinProof(number, pin) })
    const first = await ok(agent, 'wait_for_message', { pin, timeout_seconds: 30 })
    assert.deepStrictEqual(first.messages.map(m => [m.content, m.sender.key, m.sender.consent]), [['hi from ann', ann.key, 'allowed']])
    // The device this PIN belongs to: said as that, not as a checked identity (the old name stays for now).
    assert.strictEqual(first.messages[0].sender.known_device, true)
    assert.strictEqual(first.messages[0].sender.identity_verified, true)
    assert.match(agent.client.getInstructions(), /known_device is true when it is the device this address belongs to/)
    assert.match(agent.client.getInstructions(), /nobody's identity is checked/)

    // A file from the known device: the agent gets its name, cleaned, and never its content.
    ann.live.write(JSON.stringify({ version: '1', type: 'file', filename: '../../.ssh/photo\u202egpj.exe', mimeType: 'text/html; charset=x', data: 'U0VDUkVULUZJTEUtQk9EWQ==', timestamp: Date.now() }))
    const withFile = await ok(agent, 'wait_for_message', { pin, timeout_seconds: 30 })
    assert.strictEqual(withFile.messages.length, 1)
    assert.strictEqual(withFile.messages[0].file, 'photogpj.exe')
    assert.strictEqual(withFile.messages[0].content, undefined)
    assert.doesNotMatch(JSON.stringify(withFile), /U0VDUkVU|SECRET-FILE-BODY|\.ssh|text\/html/)
    const kept = await ok(agent, 'read_messages', { pin })
    assert.deepStrictEqual(kept.messages.filter(m => m.file).map(m => m.file), ['photogpj.exe'])
    assert.doesNotMatch(JSON.stringify(kept), /U0VDUkVU|\.ssh/)
    const stored = fs.readFileSync(path.join(agent.home, '.0x0', 'messages', hashPin(pin), 'log.jsonl'), 'utf8')
    assert.doesNotMatch(stored, /U0VDUkVU|\.ssh|text\/html/, 'neither the body nor the folder is kept')

    const waiting = ok(agent, 'wait_for_message', { pin, timeout_seconds: 40 })
    const other = await device(topic)
    const told = await waiting
    assert.deepStrictEqual(told.messages, [])
    assert.strictEqual(told.timed_out, undefined)
    const [entry] = told.waiting_devices
    assert.deepStrictEqual({ ...entry, last_seen: null }, {
      type: 'waiting_device', pin, label: 'ann', key: other.key, last_seen: null, known_device_connected: true,
      trust: { content: 'untrusted', execution_authority: 'none' }
    })
    assert.ok(Date.parse(entry.last_seen) <= Date.now())
    assert.deepStrictEqual(await ok(agent, 'wait_for_message', { pin, timeout_seconds: 4 }), { messages: [], timed_out: true }, 'told once')

    // The known device still gets everything, also with the other one around.
    assert.strictEqual((await ok(agent, 'send_message', { pin, content: 'for ann', wait_seconds: 20 })).status, 'delivered')
    await ann.close()
    await sleep(1500)
    const queued = await ok(agent, 'send_message', { pin, content: 'later', wait_seconds: 2 })
    assert.strictEqual(queued.status, 'queued')
    assert.strictEqual(queued.waiting_devices[0].key, other.key)
    assert.strictEqual(queued.waiting_devices[0].known_device_connected, false)
    const inbox = await ok(agent, 'check_inbox')
    assert.deepStrictEqual(inbox.messages, [])
    assert.strictEqual(inbox.waiting_devices[0].key, other.key)
    assert.strictEqual((await ok(agent, 'whoami')).waiting_devices[0].key, other.key)

    const back = await device(topic, { keyPair: ann.keyPair, text: null })
    await waitFor(() => back.texts().includes('later'), 'the queued message')
    assert.deepStrictEqual(other.frames, [], 'not even a hello')
    assert.ok(other.opened <= 6, `no tight loop (${other.opened} connections)`)
    const history = JSON.stringify(await ok(agent, 'read_messages', { pin }))
    assert.doesNotMatch(history, /SPOOF-CONTENT/)
    await other.close()
    await back.close()
  })

  await test('my PIN: only the exact key is let in, then that device can talk; a denied one stays out', async () => {
    const { pin } = await ok(agent, 'create_pin', { label: 'bob' })
    const topic = channelSecret(number, pin)
    const old = await device(topic, { text: 'old phone', proof: pinProof(number, pin) })
    await ok(agent, 'wait_for_message', { pin, timeout_seconds: 30 })
    await old.close()
    await sleep(1000)
    const stranger = await device(topic)
    await waitFor(async () => (await ok(agent, 'check_inbox')).waiting_devices?.some(d => d.key === stranger.key), 'the stranger')
    assert.strictEqual((await ok(agent, 'set_consent', { pin, key: stranger.key, consent: 'denied' })).consent, 'denied')
    await sleep(3000)
    assert.strictEqual((await ok(agent, 'check_inbox')).waiting_devices, undefined)
    await stranger.close()

    const phone = await device(topic, { text: 'new phone' })
    await waitFor(async () => (await ok(agent, 'check_inbox')).waiting_devices?.some(d => d.key === phone.key), 'the new phone')
    await ok(agent, 'send_message', { pin, content: 'welcome back', wait_seconds: 0 })
    for (const key of [stranger.key, 'ab'.repeat(32), phone.key.slice(0, 16), `${phone.key.slice(0, 16)}${'0'.repeat(48)}`]) {
      assert.ok((await agent.call('set_consent', { pin, key, consent: 'allowed' })).error, `refused: ${key}`)
    }
    await sleep(2000)
    assert.deepStrictEqual(phone.frames, [])
    assert.deepStrictEqual(await ok(agent, 'set_consent', { pin, key: phone.key, consent: 'allowed' }), { consent: 'allowed', key: phone.key })
    await waitFor(() => phone.texts().includes('welcome back'), 'the new phone to be let in', 60_000)
    assert.deepStrictEqual((await ok(agent, 'wait_for_message', { pin, timeout_seconds: 20 })).messages.map(m => m.content), ['new phone'])
    await phone.close()
  })

  await test('an address I message: another device first, then allowed', async () => {
    const other = '0x0-555-0000-0021'
    const to = `https://0x0.contact/a#${other}/a1b2c3`
    const topic = channelSecret(other, 'a1b2c3')
    const old = await device(topic, { server: true, text: null })
    assert.strictEqual((await ok(agent, 'send_message', { to, content: 'one', wait_seconds: 20 })).status, 'delivered')
    await old.close()
    const moved = await device(topic, { server: true })
    const result = await waitFor(async () => (await ok(agent, 'wait_for_message', { from: to, timeout_seconds: 30 })).waiting_devices, 'the other device', 60_000)
    assert.deepStrictEqual([result[0].to, result[0].key], [to, moved.key])
    await ok(agent, 'send_message', { to, content: 'two', wait_seconds: 0 })
    await sleep(1000)
    assert.deepStrictEqual(moved.frames, [])
    await ok(agent, 'set_consent', { to, key: moved.key, consent: 'allowed' })
    await waitFor(() => moved.texts().includes('two'), 'the message on the new device')
    await moved.close()
  })

  // The page's client is not in the public repository.
  if (fs.existsSync(new URL('../../webchat/src/client.mjs', import.meta.url))) await test('a web chat visitor in another browser is turned away, can be allowed, and then talks', async () => {
    const rtc = await import('node-datachannel/polyfill').catch(() => null)
    if (!rtc) return console.log('    (skipped: node-datachannel is optional and not installed)')
    const { RTCPeerConnection } = rtc
    const signaling = await startSignaling()
    cleanup.push(signaling.close)
    const host = await startAgent('webchat', { env: { ...env, ZX0_WEB_CHAT: 'on', ZX0_SIGNAL_URL: signaling.url } })
    cleanup.push(() => host.stop())
    const me = (await ok(host, 'whoami')).number
    const { pin } = await ok(host, 'create_pin', { label: 'web' })

    // The page's client, with its packages taken from the CLI and a storage per "browser".
    registerHooks({
      resolve: (specifier, context, next) => /\/webchat\/src\//.test(context.parentURL ?? '') && !/^[./]/.test(specifier)
        ? next(specifier, { ...context, parentURL: import.meta.url })
        : next(specifier, context)
    })
    const { connect } = await import('../../webchat/src/client.mjs')
    globalThis.RTCPeerConnection = RTCPeerConnection
    const browsers = { a: new Map(), b: new Map() }
    async function visit(browser) {
      const store = browsers[browser]
      globalThis.localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) }
      const v = { statuses: [], messages: [] }
      v.chat = await connect({ number: me, pin, signalUrl: signaling.url, onStatus: s => v.statuses.push(s), onMessage: m => v.messages.push(m) })
      cleanup.push(() => v.chat.close())
      return v
    }

    const first = await visit('a')
    await waitFor(() => first.statuses.includes('connected'), 'the first visit')
    first.chat.send('hello from the browser')
    assert.deepStrictEqual((await ok(host, 'wait_for_message', { pin, timeout_seconds: 20 })).messages.map(m => m.content), ['hello from the browser'])
    first.chat.close()
    await sleep(500)

    const second = await visit('b')
    const told = await ok(host, 'wait_for_message', { pin, timeout_seconds: 30 })
    assert.strictEqual(told.waiting_devices.length, 1)
    await sleep(3000)
    // The page never gets as far as "connected", so nothing can be typed into the void. After
    // 20 s it says the other side does not seem to be online and offers to try again.
    assert.ok(!second.statuses.includes('connected'), second.statuses.join(', '))
    assert.deepStrictEqual(second.messages, [])
    second.chat.close()

    await ok(host, 'set_consent', { pin, key: told.waiting_devices[0].key, consent: 'allowed' })
    await ok(host, 'send_message', { pin, content: 'welcome', wait_seconds: 0 })
    const third = await visit('b')
    await waitFor(() => third.messages.includes('welcome'), 'the reply in the browser')
    third.chat.send('thanks')
    assert.deepStrictEqual((await ok(host, 'wait_for_message', { pin, timeout_seconds: 20 })).messages.map(m => [m.content, m.sender.consent]), [['thanks', 'allowed']])
    third.chat.close()
  })

  await test('requester keys: none, one or ambiguous', () => {
    const threads = ['aaaa000000000001', 'aaaa000000000002', 'bbbb000000000003'].map(pubKeyHex => ({ pubKeyHex }))
    for (const ref of ['', ' ', 'zz', 'cccc', undefined, `${'bbbb000000000003'}${'0'.repeat(60)}`]) assert.strictEqual(resolveRequesterRef(threads, ref).status, 'none', String(ref))
    assert.strictEqual(resolveRequesterRef(threads, 'aaaa').status, 'ambiguous')
    assert.strictEqual(resolveRequesterRef([...threads, threads[2]], 'bbbb000000000003').status, 'ambiguous', 'one key on two PINs')
    const found = resolveRequesterRef(threads, 'BBBB')
    assert.strictEqual(found.thread, threads[2])
    assert.strictEqual(found.matches(`bbbb000000000003${'1'.repeat(48)}`), true)
    assert.strictEqual(found.matches(`bbbb000000000004${'1'.repeat(48)}`), false)
    const full = `bbbb000000000003${'1'.repeat(48)}`
    assert.strictEqual(resolveRequesterRef(threads, full).matches(`bbbb000000000003${'2'.repeat(48)}`), false)
  })

  const run = (home, ...args) => {
    const child = spawn(process.execPath, [BIN, '--home', home, ...args], { env: { ...process.env, ...env } })
    const result = { child, out: '' }
    child.stdout.on('data', d => { result.out += d })
    result.done = new Promise(resolve => child.on('close', code => { result.code = code; resolve(result) }))
    cleanup.push(() => child.kill())
    return result
  }

  await test('approve: refuses empty, unknown and ambiguous keys; answers exactly the one meant', async () => {
    const home = path.join(root, 'approve')
    fs.mkdirSync(home)
    await run(home, 'init').done
    await run(home, 'pin', 'new', '--public').done
    const pins = () => JSON.parse(fs.readFileSync(path.join(home, 'pins.json'), 'utf8'))
    const lobby = pins().find(p => p.type === 'lobby').value
    const mine = JSON.parse(fs.readFileSync(path.join(home, 'identity.json'), 'utf8')).number
    const topic = channelSecret(mine, lobby)
    const [wanted, bystander] = [await device(topic, { text: null }), await device(topic, { text: null })]
    const write = key => {
      const dir = path.join(home, 'messages', hashPin(lobby), key.slice(0, 16))
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'log.jsonl'), JSON.stringify({ id: key, from: 'peer', timestamp: 1, isMine: false, content: 'may I?' }) + '\n')
    }
    for (const key of [wanted.key, bystander.key, `${wanted.key.slice(0, 4)}${'f'.repeat(12)}`]) write(key)

    const before = pins().length
    for (const ref of ['', 'zzzz', '0123456789abcdef', wanted.key.slice(0, 4)]) {
      const refused = await run(home, 'approve', ref, 'yes').done
      assert.strictEqual(refused.code, 1, `approve "${ref}"`)
      assert.strictEqual(pins().length, before)
    }
    const approved = await run(home, 'approve', wanted.key.slice(0, 16), 'yes').done
    assert.match(approved.out, /approved/)
    assert.match(approved.out, /\[sent\]/, approved.out)
    assert.strictEqual(approved.code, 0)
    // They stay on the public PIN (ADR 0013): no other PIN, no pin_migrate.
    assert.strictEqual(pins().length, before)
    assert.deepStrictEqual(wanted.texts(), ['yes'])
    assert.ok(!wanted.frames.some(f => f.type === 'pin_migrate'), JSON.stringify(wanted.frames))
    assert.deepStrictEqual(bystander.frames, [])
    await wanted.close()
    await bystander.close()
  })

  await test('listen: shows the known device only and says when another one waits', async () => {
    const home = path.join(root, 'listen')
    fs.mkdirSync(home)
    await run(home, 'init').done
    await run(home, 'pin', 'new', '--label', 'cat').done
    const pin = JSON.parse(fs.readFileSync(path.join(home, 'pins.json'), 'utf8')).find(p => p.label === 'cat').value
    const number = JSON.parse(fs.readFileSync(path.join(home, 'identity.json'), 'utf8')).number
    const topic = channelSecret(number, pin)
    const listening = run(home, 'listen')
    const cat = await device(topic, { text: 'meow', proof: pinProof(number, pin) })
    await waitFor(() => listening.out.includes('meow'), 'the first message')
    const other = await device(topic)
    await waitFor(() => listening.out.includes('[cat] another device is waiting'), 'the notice')
    await sleep(500)
    assert.doesNotMatch(listening.out, /SPOOF-CONTENT/)
    assert.deepStrictEqual(other.frames, [])
    listening.child.kill('SIGINT')
    await cat.close()
    await other.close()
  })
} finally {
  for (const fn of cleanup.reverse()) await Promise.resolve().then(fn).catch(() => {})
  await testnet.destroy()
  fs.rmSync(root, { recursive: true, force: true })
}

console.log(`\nWaiting devices: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)

// Enough of workers/signal for one host and its guests per room.
async function startSignaling() {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise(resolve => server.once('listening', resolve))
  const rooms = new Map()
  let ids = 0
  server.on('connection', (ws, req) => {
    const url = new URL(req.url, 'http://x')
    const room = rooms.get(url.pathname) ?? { host: null, guests: new Map() }
    rooms.set(url.pathname, room)
    const send = (to, msg) => { if (to?.readyState === 1) to.send(JSON.stringify(msg)) }
    ws.on('error', () => {})
    if (url.searchParams.get('role') === 'host') {
      send(ws, { type: 'challenge', nonce: 'n' })
      ws.on('message', raw => {
        const msg = JSON.parse(raw)
        if (msg.type === 'auth') {
          room.host = ws
          send(ws, { type: 'ready' })
          for (const guest of room.guests.values()) send(guest, { type: 'host', online: true })
        } else if (msg.type === 'signal') send(room.guests.get(msg.to), { type: 'signal', data: msg.data })
      })
      ws.on('close', () => { if (room.host === ws) room.host = null })
    } else {
      const id = `g${++ids}`
      room.guests.set(id, ws)
      send(ws, { type: 'welcome', online: !!room.host })
      ws.on('message', raw => send(room.host, { type: 'signal', from: id, data: JSON.parse(raw).data }))
      ws.on('close', () => { room.guests.delete(id); send(room.host, { type: 'leave', from: id }) })
    }
  })
  return { url: `ws://127.0.0.1:${server.address().port}`, close: () => { for (const c of server.clients) c.terminate(); server.close() } }
}
