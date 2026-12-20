/**
 * `c0x0 web` end to end on a local hyperdht testnet: one engine serves every open tab (sends from
 * any tab go out in order, every tab sees what arrives, answers go to the tab that asked), a reply
 * on a public PIN keeps the requester there and goes out at once, a reply to a requester who left
 * waits for them, deny works, a failing command does not stop the server, missing files
 * are 404, a busy port moves to the next one, and stopping tells the tabs.
 */

import assert from 'assert'
import fs from 'fs'
import os from 'os'
import path from 'path'
import Hyperswarm from 'hyperswarm'
import createTestnet from 'hyperdht/testnet.js'
import WebSocket from 'ws'

const home = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-web-server-'))
const testnet = await createTestnet(3)
Object.assign(process.env, {
  ZX0_HOME: home,
  ZX0_TEST_BOOTSTRAP: testnet.bootstrap.map(n => `${n.host}:${n.port}`).join(','),
  ZX0_WEB_CHAT: 'off',
  ZX0_PUBLIC_RELAYS: '',
  ZX0_RELAY: '',
  ZX0_PUSH: 'off'
})

const identityStore = await import('../src/storage/identity.js')
const { channelSecret } = await import('../src/core/channel.js')
const { createAck, createHello } = await import('../src/core/legacy-ack.js')
const { createMessage } = await import('../src/core/message.js')
const { createProof, pinProof } = await import('../src/core/pin-proof.js')
const { startWebServer, STOPPED_CLOSE_CODE } = await import('../src/web/server.js')
const { webPort } = await import('../src/commands/web.js')
const trustStore = await import('../src/storage/trust.js')

const NUMBER = '0x0-123-4567-8901'
identityStore.save({ number: NUMBER, createdAt: Date.now() })

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const cleanup = []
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

// A browser tab: what it was sent, and a way to send commands.
async function tab(server) {
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}`, ['0x0-v1', `0x0-session.${server.sessionToken}`], { origin: `http://127.0.0.1:${server.port}` })
  const t = { ws, events: [], closeCode: null }
  ws.on('message', raw => t.events.push(JSON.parse(raw.toString())))
  ws.on('close', code => { t.closeCode = code })
  t.send = (cmd, payload = {}) => ws.send(JSON.stringify({ cmd, ...payload }))
  t.all = name => t.events.filter(e => e.event === name)
  t.next = (name, match = () => true, what = name) => waitFor(() => t.all(name).find(match), what)
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
  await t.next('init')
  cleanup.push(() => ws.terminate())
  return t
}

// Someone on a topic: records what it is sent (ACKing messages) and can write.
// With `proof` (pinProof of the address) it proves the PIN first, as 0x0 does; a new device
// that does not waits for a decision.
async function device(topic, { keyPair, proof } = {}) {
  const swarm = new Hyperswarm({ bootstrap: testnet.bootstrap, ...(keyPair ? { keyPair } : {}) })
  const d = { keyPair: swarm.keyPair, key: swarm.keyPair.publicKey.toString('hex'), frames: [], live: null }
  swarm.on('connection', conn => {
    d.live = conn
    conn.on('error', () => {})
    conn.on('close', () => { if (d.live === conn) d.live = null })
    if (proof) conn.write(createProof(proof, conn))
    conn.write(createHello())
    conn.on('data', data => {
      const frame = JSON.parse(data.toString())
      if (frame.type === 'proof') return
      d.frames.push(frame)
      if (frame.type === 'message' && frame.id) conn.write(createAck(frame.id))
    })
  })
  const discovery = swarm.join(topic, { server: false, client: true })
  await discovery.flushed()
  const again = setInterval(() => { if (!d.live) discovery.refresh({ client: true, server: false }).catch(() => {}) }, 1500)
  d.texts = () => d.frames.filter(f => f.type === 'message').map(f => f.content)
  d.connected = () => waitFor(() => d.live, 'a connection')
  d.say = (text, id) => d.live.write(createMessage(text, id))
  d.close = async () => { clearInterval(again); await swarm.destroy() }
  cleanup.push(() => d.close())
  return d
}

console.log('\nWeb server (one engine for every tab)')

const server = await startWebServer(0)
cleanup.push(() => server.close())

try {
  const t1 = await tab(server)
  const t2 = await tab(server)

  await test('two tabs: what arrives shows in both, what either sends goes out, answers only to the tab that asked', async () => {
    t1.send('pin.create', { label: 'ann' })
    const { data: pin } = await t1.next('pin.created')
    await t2.next('pin.created', e => e.data.id === pin.id, 'the other tab told of the PIN')
    const ann = await device(channelSecret(NUMBER, pin.value), { proof: pinProof(NUMBER, pin.value) })
    await ann.connected()
    ann.say('hi both', 'ann-0001')
    for (const t of [t1, t2]) await t.next('message.received', e => e.pinId === pin.id && e.data.content === 'hi both', 'the message in each tab')

    t2.send('message.send', { pinId: pin.id, content: 'from tab 2', localId: 'tab2-0001' })
    await waitFor(() => ann.texts().includes('from tab 2'), 'tab 2\'s message')
    const queued = await t1.next('message.queued', e => e.localId === 'tab2-0001', 'tab 1 told of tab 2\'s message')
    assert.strictEqual(queued.data.content, 'from tab 2')
    await t1.next('message.delivered', e => e.localId === 'tab2-0001')

    const before = t2.all('messages.list').length
    t1.send('messages.list', { pinId: pin.id })
    const list = await t1.next('messages.list', e => e.pinId === pin.id)
    assert.ok(list.data.some(m => m.content === 'from tab 2'))
    await sleep(300)
    assert.strictEqual(t2.all('messages.list').length, before, 'the list went only to the tab that asked')

    // Sent from both tabs while they are away: one outbox, in the order written.
    await ann.close()
    await t1.next('peer.status', e => e.pinId === pin.id && e.status === 'disconnected')
    t1.send('message.send', { pinId: pin.id, content: 'one', localId: 'tab1-0002' })
    await t1.next('message.queued', e => e.localId === 'tab1-0002')
    t2.send('message.send', { pinId: pin.id, content: 'two', localId: 'tab2-0002' })
    await t2.next('message.queued', e => e.localId === 'tab2-0002')
    const back = await device(channelSecret(NUMBER, pin.value), { keyPair: ann.keyPair })
    await waitFor(() => back.texts().includes('two'), 'both queued messages')
    assert.deepStrictEqual(back.texts().filter(t => t === 'one' || t === 'two'), ['one', 'two'])
    for (const t of [t1, t2]) await t.next('message.delivered', e => e.localId === 'tab1-0002', 'delivered seen in each tab')
    await back.close()
  })

  await test('a tab opened later is shown who is connected now', async () => {
    t1.send('pin.create', { label: 'later' })
    const { data: pin } = await t1.next('pin.created', e => e.data.label === 'later')
    const dev = await device(channelSecret(NUMBER, pin.value), { proof: pinProof(NUMBER, pin.value) })
    await t1.next('peer.status', e => e.pinId === pin.id && e.status === 'connected')
    const t3 = await tab(server)
    await waitFor(() => t3.all('peer.status').find(e => e.pinId === pin.id && e.status === 'connected'), 'the status replayed')
    t3.ws.close()
    await dev.close()
  })

  await test('contact: a message waiting in the outbox is listed as queued when the chat is opened again; chat.started only to the tab that asked', async () => {
    const address = { theirNumber: '0x0-222-3333-4444', theirPin: 'feedfacefeedface' }
    t1.send('chat.start', address)
    const started = await t1.next('chat.started')
    await sleep(300)
    assert.strictEqual(t2.all('chat.started').length, 0, 'the other tab does not jump to that chat')
    t1.send('contact.message.send', { contactId: started.contactId, content: 'while away', localId: 'contact-0001' })
    const queued = await t2.next('message.queued', e => e.localId === 'contact-0001')
    assert.strictEqual(queued.data.content, 'while away')
    t1.send('chat.start', address)
    const list = await t1.next('contact.messages.list', e => e.data.some(m => m.localId === 'contact-0001'), 'the queued message in the list')
    assert.strictEqual(list.data.find(m => m.localId === 'contact-0001').status, 'queued')
    t1.send('contact.remove', { contactId: started.contactId })
    await t1.next('contact.removed')
  })

  await test('public PIN: a reply keeps them on the PIN and goes out at once; a reply to someone who left waits for them', async () => {
    t1.send('pin.create', { type: 'lobby', label: 'shop' })
    const { data: lobby } = await t1.next('pin.created', e => e.data.type === 'lobby')
    const carol = await device(channelSecret(NUMBER, lobby.value))
    await carol.connected()
    carol.say('can I ask?', 'carol-0001')
    await t2.next('lobby.message', e => e.pinId === lobby.id && e.pubKeyHex === carol.key)

    t2.send('message.send', { pinId: lobby.id, pubKeyHex: carol.key, content: 'welcome', localId: 'lobby-0001' })
    const queued = await t1.next('message.queued', e => e.localId === 'lobby-0001', 'tab 1 told of tab 2\'s reply')
    assert.strictEqual(queued.shortKey, carol.key.slice(0, 16))
    await waitFor(() => carol.texts().includes('welcome'), 'the reply')
    assert.ok(!carol.frames.some(f => f.type === 'pin_migrate'), 'no move to another PIN (ADR 0013)')
    await t1.next('message.sent', e => e.localId === 'lobby-0001', 'tab 1 sees tab 2\'s reply delivered')

    // Their next message comes on the same PIN.
    carol.say('still here', 'carol-0002')
    await t1.next('lobby.message', e => e.pinId === lobby.id && e.pubKeyHex === carol.key && e.data.content === 'still here', 'the next message on the public PIN')

    // Gone: the reply is kept and written when they come back.
    await carol.close()
    await t1.next('lobby.disconnected', e => e.pubKeyHex === carol.key)
    t1.send('message.send', { pinId: lobby.id, pubKeyHex: carol.key, content: 'see you', localId: 'lobby-0002' })
    const waiting = await t2.next('message.queued', e => e.localId === 'lobby-0002')
    assert.strictEqual(waiting.shortKey, carol.key.slice(0, 16))
    const again = await device(channelSecret(NUMBER, lobby.value), { keyPair: carol.keyPair })
    await waitFor(() => again.texts().includes('see you'), 'the reply that waited')
    await t1.next('message.sent', e => e.localId === 'lobby-0002')
    await again.close()
  })

  await test('public PIN: deny keeps a requester out', async () => {
    const lobby = (await t1.next('pin.created', e => e.data.type === 'lobby')).data
    const dave = await device(channelSecret(NUMBER, lobby.value))
    await dave.connected()
    dave.say('spam 1', 'dave-0001')
    await t1.next('lobby.message', e => e.pubKeyHex === dave.key)
    t1.send('peer.consent', { pinId: lobby.id, pubKeyHex: dave.key, expectedKey: dave.key, consent: 'denied' })
    await t1.next('lobby.disconnected', e => e.pubKeyHex === dave.key, 'the requester dropped')
    await sleep(2000)
    if (dave.live) dave.say('spam 2', 'dave-0002')
    await sleep(500)
    assert.strictEqual(t1.all('lobby.message').filter(e => e.pubKeyHex === dave.key).length, 1)
    await dave.close()
  })

  await test('public PIN: a page opened later reads, replies to and lists a requester by its thread', async () => {
    const lobby = (await t1.next('pin.created', e => e.data.type === 'lobby')).data
    const erin = await device(channelSecret(NUMBER, lobby.value))
    await erin.connected()
    erin.say('erin asks', 'erin-0001')
    await t1.next('lobby.message', e => e.pubKeyHex === erin.key)
    await erin.close()
    await t1.next('lobby.disconnected', e => e.pubKeyHex === erin.key)
    const short = erin.key.slice(0, 16)

    // As after a reload: the threads carry the full key, once per requester.
    const t3 = await tab(server)
    t3.send('lobby.list', { pinId: lobby.id })
    const { data: threads } = await t3.next('lobby.threads', e => e.pinId === lobby.id)
    const erins = threads.filter(t => t.shortKey === short)
    assert.strictEqual(erins.length, 1, JSON.stringify(threads))
    assert.strictEqual(erins[0].pubKeyHex, erin.key)

    // A reply by the thread's name (all a page may know) is queued for the full key.
    t3.send('message.send', { pinId: lobby.id, pubKeyHex: short, content: 'reply from a later tab', localId: 'lobby-0003' })
    const queued = await t3.next('message.queued', e => e.localId === 'lobby-0003')
    assert.strictEqual(queued.pubKeyHex, erin.key)
    t3.send('lobby.thread', { pinId: lobby.id, pubKeyHex: short })
    const thread = await t3.next('lobby.thread.messages', e => e.shortKey === short)
    assert.strictEqual(thread.pubKeyHex, erin.key)
    assert.deepStrictEqual(thread.data.map(m => [m.content, m.status ?? null]), [['erin asks', null], ['reply from a later tab', 'queued']])

    const back = await device(channelSecret(NUMBER, lobby.value), { keyPair: erin.keyPair })
    await waitFor(() => back.texts().includes('reply from a later tab'), 'the reply from the later tab')
    await back.close()
  })

  await test('public PIN: a requester denied while away stays denied when written to', async () => {
    const lobby = (await t1.next('pin.created', e => e.data.type === 'lobby')).data
    const frank = await device(channelSecret(NUMBER, lobby.value))
    await frank.connected()
    frank.say('frank asks', 'frank-0001')
    await t1.next('lobby.message', e => e.pubKeyHex === frank.key)
    await frank.close()
    await t1.next('lobby.disconnected', e => e.pubKeyHex === frank.key)

    const short = frank.key.slice(0, 16)
    t2.send('peer.consent', { pinId: lobby.id, pubKeyHex: short, expectedKey: short, consent: 'denied' })
    // Every tab gets the list without them.
    await t1.next('lobby.threads', e => e.pinId === lobby.id && !e.data.some(t => t.shortKey === short), 'the list without the denied requester')
    t1.send('message.send', { pinId: lobby.id, pubKeyHex: frank.key, content: 'to a denied one', localId: 'lobby-0004' })
    await sleep(500)
    assert.ok(!t1.all('message.queued').some(e => e.localId === 'lobby-0004'), 'not queued')
    const channelId = channelSecret(NUMBER, lobby.value).toString('hex')
    assert.strictEqual(trustStore.requesters(channelId).find(r => r.key === frank.key)?.consent, 'denied')
  })

  await test('a frame past the limit closes only that tab; the server goes on', async () => {
    const big = await tab(server)
    big.ws.on('error', () => {})
    big.ws.send(JSON.stringify({ cmd: 'pin.create', label: 'x'.repeat(2 * 1024 * 1024) }))
    await waitFor(() => big.closeCode !== null, 'the big tab closed')
    const before = t1.all('inbox.list').length
    t1.send('inbox.list')
    await waitFor(() => t1.all('inbox.list').length > before, 'an answer after the big frame')
  })

  await test('a command that fails or has a bad value does not stop the server', async () => {
    t1.send('pin.create', { expiry: 5 })
    t1.send('pin.create', { expiry: 'garbage' })
    t1.send('pin.create', { expiry: { a: 1 } })
    // Past 52w is refused, as `c0x0 pin new` and the MCP tool refuse it.
    t1.send('pin.create', { expiry: '53w', label: 'too long' })
    t1.send('pin.create', { expiry: '9000h', label: 'too long' })
    t1.ws.send('null')
    t1.ws.send('[1,2]')
    const before = t1.all('inbox.list').length
    t1.send('inbox.list')
    await waitFor(() => t1.all('inbox.list').length > before, 'an answer after the bad commands')
    assert.ok(!t1.all('pin.created').some(e => e.data.expiry === 'garbage' || e.data.expiry === 5 || e.data.label === 'too long'))
    t1.send('pin.create', { expiry: '24h', label: 'day' })
    const day = await t1.next('pin.created', e => e.data.label === 'day')
    assert.ok(day.data.expiresAt > Date.now())
  })

  await test('a path that is not a built file is 404', async () => {
    for (const p of ['/assets/missing.js', '/favicon.ico', '/some/route']) {
      const res = await fetch(`http://127.0.0.1:${server.port}${p}`)
      assert.strictEqual(res.status, 404, p)
    }
  })

  await test('--port: a number from 0 to 65535; a busy port moves to the next one', async () => {
    assert.deepStrictEqual(['3000', '0', '65535', 3001].map(webPort), [3000, 0, 65535, 3001])
    for (const bad of ['abc', '-5', '70000', '30.5', '', '1e3']) assert.strictEqual(webPort(bad), null, bad)
    const next = await startWebServer(server.port)
    try {
      assert.strictEqual(next.port, server.port + 1)
    } finally {
      await next.close()
    }
  })

  await test('stopping tells the open tabs, so they stop reconnecting', async () => {
    await server.close()
    await waitFor(() => t1.closeCode !== null && t2.closeCode !== null, 'both tabs closed')
    assert.strictEqual(t1.closeCode, STOPPED_CLOSE_CODE)
    assert.strictEqual(t2.closeCode, STOPPED_CLOSE_CODE)
  })
} finally {
  for (const fn of cleanup.reverse()) await Promise.resolve().then(fn).catch(() => {})
  await testnet.destroy()
  fs.rmSync(home, { recursive: true, force: true })
}

console.log(`\nWeb server: ${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
