import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import ts from 'typescript'
import { DURATION_RE, parseExpiry } from '../src/core/expiry.js'
import * as uri from '../src/core/uri.js'
import { CONSENT } from '../src/storage/trust.js'

const API_PATH = fileURLToPath(new URL('../src/web/api.js', import.meta.url))
const API_SOURCE = fs.readFileSync(API_PATH, 'utf8')
const API_CODE = ts.transpileModule(API_SOURCE, {
  compilerOptions: {
    allowJs: true,
    esModuleInterop: true,
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022
  },
  fileName: API_PATH
}).outputText

const swarms = []
const scheduled = []
let state
let sequence = 0
let generated = 0

function hashPin(value) {
  return crypto.createHash('sha256').update(value).digest('hex')
}

function nextId(prefix) {
  sequence += 1
  return `${prefix}-${sequence}`
}

function reset({ pins = [], queue = [] } = {}) {
  state = {
    identity: { number: '0x0-123-4567-8901', createdAt: 1 },
    pins: pins.slice(),
    queue: queue.slice(),
    messages: new Map(),
    contacts: [],
    push: null
  }
  swarms.length = 0
  scheduled.length = 0
  sequence = 0
  generated = 0
}

function makePin({ value = 'a1b2c3', type = 'direct', expiry = 'none', expiresAt = null } = {}) {
  return {
    id: nextId('pin'),
    value,
    valueHash: hashPin(value),
    label: '',
    expiry,
    expiresAt,
    type,
    createdAt: Date.now(),
    isActive: true
  }
}

function active(pin, now = Date.now()) {
  return !!pin && pin.isActive === true &&
    (pin.expiresAt === null || pin.expiresAt === undefined || pin.expiresAt > now)
}

function generatePin(length = 6) {
  generated += 1
  return (0xdead00 + generated).toString(16).padStart(length, '0').slice(-length)
}

class FakeEmitter {
  constructor() {
    this.handlers = new Map()
  }

  on(event, handler) {
    const handlers = this.handlers.get(event) || []
    handlers.push(handler)
    this.handlers.set(event, handlers)
    return this
  }

  async emit(event, ...args) {
    const handlers = this.handlers.get(event) || []
    await Promise.all(handlers.map(handler => handler(...args)))
  }
}

class FakeConnection extends FakeEmitter {
  constructor(pubKeyHex = '0011223344556677') {
    super()
    this.remotePublicKey = Buffer.from(pubKeyHex, 'hex')
    this.writes = []
    this.destroyed = false
  }

  write(data) {
    this.writes.push(Buffer.isBuffer(data) ? data : Buffer.from(String(data)))
  }

  destroy() {
    this.destroyed = true
  }
}

class FakeSwarm extends FakeEmitter {
  constructor() {
    super()
    this.destroyed = false
    this.joined = null
    swarms.push(this)
  }

  join(...args) {
    this.joined = args
  }

  async destroy() {
    this.destroyed = true
  }
}

class FakeWebSocket extends FakeEmitter {
  constructor() {
    super()
    this.OPEN = 1
    this.readyState = this.OPEN
    this.sent = []
  }

  send(raw) {
    this.sent.push(JSON.parse(raw))
  }

  async receive(message) {
    await this.emit('message', Buffer.from(JSON.stringify(message)))
    await flush()
  }

  async close() {
    this.readyState = 3
    await this.emit('close')
    await flush()
  }
}

function scheduleAt(timestamp, callback) {
  const timer = {
    timestamp,
    cancelled: false,
    cancel() {
      this.cancelled = true
    },
    async fire() {
      if (!this.cancelled) await callback()
    }
  }
  scheduled.push(timer)
  return timer
}

function parseMessage(raw) {
  try {
    const message = JSON.parse(raw.toString())
    return message.version && message.type ? message : null
  } catch {
    return null
  }
}

function createMessage(content) {
  return JSON.stringify({ version: '1', type: 'message', content, timestamp: Date.now() })
}

function createFileMessage(filename, mimeType, data) {
  return Buffer.from(JSON.stringify({ version: '1', type: 'file', filename, mimeType, data, timestamp: Date.now() }))
}

function createPinMigrate(number, pin) {
  return JSON.stringify({ version: '1', type: 'pin_migrate', newPin: pin, newUri: `0x0://${number}/${pin}` })
}

function channelSecret() {
  return Buffer.alloc(32)
}

function messageKey(pinValue, pubKeyHex = null) {
  return `${pinValue}\u0000${pubKeyHex || ''}`
}

const identityStore = {
  load: () => state.identity,
  save: identity => { state.identity = identity }
}

const pinsStore = {
  loadAll: () => state.pins,
  getActive: () => state.pins.filter(pin => active(pin)),
  findByValue: value => state.pins.find(pin => pin.value === value && active(pin)) || null,
  findById: id => state.pins.find(pin => pin.id === id) || null,
  isActive: pin => active(pin),
  isCurrentActive: pin => {
    const current = state.pins.find(candidate => candidate.id === pin?.id)
    return !!current && current.valueHash === pin.valueHash && active(current)
  },
  create: ({ value, label = '', expiry = 'none', expiresAt = null, type = 'direct' }) => {
    const pin = makePin({ value, type, expiry, expiresAt })
    pin.label = label
    state.pins.push(pin)
    return pin
  },
  update: (id, changes) => {
    const index = state.pins.findIndex(pin => pin.id === id)
    if (index < 0) return null
    state.pins[index] = { ...state.pins[index], ...changes }
    return state.pins[index]
  },
  rotate: (id, value) => pinsStore.update(id, { value, valueHash: hashPin(value) }),
  revoke: id => pinsStore.update(id, { isActive: false })
}

const queueStore = {
  purgeExpired: () => {
    state.queue = state.queue.filter(item => item.expiresAt > Date.now())
  },
  loadAll: () => state.queue,
  append: ({ type, pinId = null, pinValueHash = null, theirNumber = null, pin = null, content, localId = null }) => {
    const item = {
      id: localId || nextId('queue'),
      type,
      pinId,
      pinValueHash,
      theirNumber,
      pin,
      content,
      timestamp: Date.now(),
      expiresAt: Date.now() + 72 * 3_600_000
    }
    state.queue.push(item)
    return item
  },
  remove: id => { state.queue = state.queue.filter(item => item.id !== id) },
  removeByPinId: pinId => {
    const before = state.queue.length
    state.queue = state.queue.filter(item => !(item.type === 'pin' && item.pinId === pinId))
    return before - state.queue.length
  },
  removeByPinValueHash: (pinId, pinValueHash) => {
    const before = state.queue.length
    state.queue = state.queue.filter(item => !(
      item.type === 'pin' && item.pinId === pinId && item.pinValueHash === pinValueHash
    ))
    return before - state.queue.length
  },
  removeAllPinMessages: () => {
    const before = state.queue.length
    state.queue = state.queue.filter(item => item.type !== 'pin')
    return before - state.queue.length
  }
}

const messagesStore = {
  list: (pinValue, limit = 100, pubKeyHex = null) =>
    (state.messages.get(messageKey(pinValue, pubKeyHex)) || []).slice(-limit),
  listLobbyThreads: () => [],
  append: (pinValue, message) => {
    const key = messageKey(pinValue, message.pubKeyHex)
    const list = state.messages.get(key) || []
    list.push({ id: nextId('message'), timestamp: Date.now(), ...message })
    state.messages.set(key, list)
  }
}

const contactsStore = {
  loadAll: () => state.contacts,
  create: data => {
    const contact = { id: nextId('contact'), ...data }
    state.contacts.push(contact)
    return contact
  },
  findByPublicKey: key => state.contacts.find(contact => contact.peerPublicKey === key) || null,
  updatePublicKey: (id, key) => {
    const contact = state.contacts.find(item => item.id === id)
    if (contact) contact.peerPublicKey = key
  },
  updatePin: (id, pin) => {
    const contact = state.contacts.find(item => item.id === id)
    if (contact) contact.theirPin = pin
  },
  updateLabel: () => {},
  remove: id => { state.contacts = state.contacts.filter(contact => contact.id !== id) }
}

const notificationStore = {
  load: () => state.push,
  setPushToken: (token, platform) => { state.push = { token, platform } },
  disable: () => { state.push = null }
}

// In-memory trust store with the same pinning rules as src/storage/trust.js.
const trustRecords = new Map()
const trustStore = {
  CONSENT,
  check(channelId, key, firstConsent) {
    const record = trustRecords.get(channelId)
    if (!record) {
      trustRecords.set(channelId, { key, consent: firstConsent })
      return { consent: firstConsent, keyChanged: false }
    }
    return record.key === key ? { consent: record.consent, keyChanged: false } : { consent: CONSENT.unknown, keyChanged: true }
  },
  set(channelId, key, consent) { trustRecords.set(channelId, { key, consent }) }
}

const stubs = {
  '../core/swarm.js': {
    createSwarm: () => new FakeSwarm(),
    openChannel: (topic, onConnection) => { const swarm = new FakeSwarm(); swarm.on('connection', onConnection); return swarm }
  },
  '../core/channel.js': { channelSecret },
  '../core/message.js': { createMessage, createFileMessage, createPinMigrate, parseMessage },
  '../core/pin.js': { generatePin },
  '../core/expiry.js': { scheduleAt, DURATION_RE, parseExpiry },
  '../core/uri.js': uri,
  '../core/identity.js': { generateNumber: () => '0x0-999-9999-9999' },
  '../core/notification-client.js': {
    notifyRecipient: () => Promise.resolve(false),
    queueNotificationSync: () => Promise.resolve()
  },
  '../storage/identity.js': identityStore,
  '../storage/pins.js': pinsStore,
  '../storage/messages.js': messagesStore,
  '../storage/contacts.js': contactsStore,
  '../storage/queue.js': queueStore,
  '../storage/notification.js': notificationStore,
  '../storage/trust.js': trustStore
}

function requireStub(id) {
  if (id === 'path') return path
  if (id === 'crypto') return crypto
  if (id in stubs) return stubs[id]
  throw new Error(`unexpected require: ${id}`)
}

function loadApi() {
  const module = { exports: {} }
  const context = vm.createContext({
    Buffer,
    Date,
    JSON,
    Promise,
    clearTimeout,
    console,
    exports: module.exports,
    module,
    __dirname: path.dirname(API_PATH),
    __filename: API_PATH,
    process: { env: {} },
    queueMicrotask,
    require: requireStub,
    setTimeout
  })
  vm.runInContext(API_CODE, context, { filename: API_PATH })
  return module.exports
}

const { createApiHandler } = loadApi()

async function flush() {
  await Promise.resolve()
  await Promise.resolve()
}

async function setup({ pins = [], queue = [] } = {}) {
  reset({ pins, queue })
  trustRecords.clear()
  const ws = new FakeWebSocket()
  ws.engine = createApiHandler(ws)
  await flush()
  return ws
}

function events(ws, name) {
  return ws.sent.filter(event => event.event === name)
}

function written(conn) {
  return conn.writes.map(raw => JSON.parse(raw.toString()))
}

let passed = 0
let failed = 0

async function test(name, fn) {
  try {
    await fn()
    console.log(`  ✓ ${name}`)
    passed += 1
  } catch (error) {
    console.log(`  ✗ ${name}`)
    console.log(`    ${error.stack || error.message}`)
    failed += 1
  }
}

console.log('\n── API PIN lifecycle integration')

await test('pin.create saves and returns the requested display value', async () => {
  const ws = await setup()
  await ws.receive({ cmd: 'pin.create', value: 'a1b2c3', type: 'direct' })
  const created = events(ws, 'pin.created')[0]?.data
  assert.equal(created?.value, 'a1b2c3')
  assert.equal(pinsStore.findById(created.id)?.value, 'a1b2c3')
})

await test('lobby revoke destroys the swarm and rejects later data', async () => {
  const pin = makePin({ type: 'lobby' })
  const ws = await setup({ pins: [pin] })
  await ws.receive({ cmd: 'messages.list', pinId: pin.id })
  const swarm = swarms[0]
  const conn = new FakeConnection()
  await swarm.emit('connection', conn)
  await ws.receive({ cmd: 'pin.revoke', pinId: pin.id })
  const before = events(ws, 'lobby.message').length
  await conn.emit('data', Buffer.from(JSON.stringify({ version: '1', type: 'message', content: 'late' })))
  assert.equal(swarm.destroyed, true)
  assert.equal(events(ws, 'lobby.message').length, before)
  assert.equal(pinsStore.findById(pin.id).isActive, false)
})

await test('lobby rotate destroys the old channel before opening the new one', async () => {
  const pin = makePin({ type: 'lobby' })
  const ws = await setup({ pins: [pin] })
  await ws.receive({ cmd: 'messages.list', pinId: pin.id })
  const oldSwarm = swarms[0]
  const oldConn = new FakeConnection()
  await oldSwarm.emit('connection', oldConn)
  await ws.receive({ cmd: 'pin.rotate', pinId: pin.id })
  const rotated = pinsStore.findById(pin.id)
  assert.equal(oldSwarm.destroyed, true)
  assert.notEqual(rotated.value, pin.value)
  await oldConn.emit('data', Buffer.from(JSON.stringify({ version: '1', type: 'message', content: 'old' })))
  assert.equal(events(ws, 'lobby.message').length, 0)
  await ws.receive({ cmd: 'messages.list', pinId: pin.id })
  assert.equal(swarms.length, 2)
  assert.equal(swarms[1].destroyed, false)
})

await test('number renew destroys lobby connections and emits inbox.list', async () => {
  const pin = makePin({ type: 'lobby' })
  const ws = await setup({ pins: [pin] })
  await ws.receive({ cmd: 'messages.list', pinId: pin.id })
  const swarm = swarms[0]
  const conn = new FakeConnection()
  await swarm.emit('connection', conn)
  await ws.receive({ cmd: 'number.renew' })
  const before = events(ws, 'lobby.message').length
  await conn.emit('data', Buffer.from(JSON.stringify({ version: '1', type: 'message', content: 'late' })))
  assert.equal(swarm.destroyed, true)
  assert.equal(pinsStore.isActive(pinsStore.findById(pin.id)), false)
  assert.equal(events(ws, 'lobby.message').length, before)
  assert.ok(events(ws, 'inbox.list').length > 0)
})

for (const [label, payload, eventName] of [
  ['text', { version: '1', type: 'message', content: 'one' }, 'message.received'],
  ['file', { version: '1', type: 'file', filename: 'one.txt', mimeType: 'text/plain', data: 'b25l' }, 'file.received']
]) {
  await test(`once ${label} receive revokes the channel and rejects the second receive`, async () => {
    const pin = makePin({ expiry: 'once' })
    const ws = await setup({ pins: [pin] })
    await ws.receive({ cmd: 'messages.list', pinId: pin.id })
    const swarm = swarms[0]
    const conn = new FakeConnection()
    await swarm.emit('connection', conn)
    await conn.emit('data', Buffer.from(JSON.stringify(payload)))
    const first = events(ws, eventName).length
    assert.equal(first, 1)
    assert.equal(pinsStore.findById(pin.id).isActive, false)
    assert.equal(swarm.destroyed, true)
    await conn.emit('data', Buffer.from(JSON.stringify({ ...payload, content: 'two', data: 'dHdv' })))
    assert.equal(events(ws, eventName).length, first)
  })
}

await test('rotating a queued PIN does not deliver old content to the new channel', async () => {
  const pin = makePin()
  const ws = await setup({ pins: [pin] })
  await ws.receive({ cmd: 'message.send', pinId: pin.id, content: 'old content' })
  assert.equal(state.queue.filter(item => item.type === 'pin').length, 1)
  await ws.receive({ cmd: 'pin.rotate', pinId: pin.id })
  assert.equal(state.queue.filter(item => item.type === 'pin').length, 0)
  await ws.receive({ cmd: 'messages.list', pinId: pin.id })
  const conn = new FakeConnection()
  await swarms[0].emit('connection', conn)
  assert.deepEqual(written(conn), [])
})

await test('stale old connection data and close cannot stop the new channel', async () => {
  const pin = makePin()
  const ws = await setup({ pins: [pin] })
  await ws.receive({ cmd: 'messages.list', pinId: pin.id })
  const oldSwarm = swarms[0]
  const oldConn = new FakeConnection()
  await oldSwarm.emit('connection', oldConn)
  pinsStore.rotate(pin.id, 'd4e5f6')
  await ws.receive({ cmd: 'messages.list', pinId: pin.id })
  const newConn = new FakeConnection()
  await swarms[1].emit('connection', newConn)
  const receivedBefore = events(ws, 'message.received').length
  await oldConn.emit('data', Buffer.from(JSON.stringify({ version: '1', type: 'message', content: 'stale' })))
  await oldConn.emit('close')
  assert.equal(events(ws, 'message.received').length, receivedBefore)
  await ws.receive({ cmd: 'message.send', pinId: pin.id, content: 'new channel' })
  assert.deepEqual(written(newConn).map(message => message.content), ['new channel'])
  assert.equal(pinsStore.findById(pin.id).isActive, true)
})

await test('an old connection close in the same swarm cannot clear the newer connection', async () => {
  const pin = makePin()
  const ws = await setup({ pins: [pin] })
  await ws.receive({ cmd: 'messages.list', pinId: pin.id })
  const conn1 = new FakeConnection()
  const conn2 = new FakeConnection()
  await swarms[0].emit('connection', conn1)
  await swarms[0].emit('connection', conn2)
  await conn1.emit('close')
  await ws.receive({ cmd: 'message.send', pinId: pin.id, content: 'still connected' })
  assert.deepEqual(written(conn2).map(message => message.content), ['still connected'])
})

await test('legacy unbound PIN queue remains on disk but is not restored', async () => {
  const legacy = {
    id: 'legacy-queue',
    type: 'pin',
    pinId: 'missing-pin',
    content: 'keep for manual handling',
    timestamp: Date.now(),
    expiresAt: Date.now() + 72 * 3_600_000
  }
  const ws = await setup({ queue: [legacy] })
  assert.equal(state.queue.some(item => item.id === legacy.id), true)
  assert.equal(events(ws, 'message.delivered').length, 0)
})

await test('expired PIN destroys the connection and rejects later data', async () => {
  const pin = makePin({ expiresAt: Date.now() + 60_000 })
  const ws = await setup({ pins: [pin] })
  await ws.receive({ cmd: 'messages.list', pinId: pin.id })
  const swarm = swarms[0]
  const conn = new FakeConnection()
  await swarm.emit('connection', conn)
  const timer = scheduled.find(item => item.timestamp === pin.expiresAt)
  assert.ok(timer)
  pinsStore.update(pin.id, { expiresAt: Date.now() - 1 })
  await timer.fire()
  await flush()
  const before = events(ws, 'message.received').length
  await conn.emit('data', Buffer.from(JSON.stringify({ version: '1', type: 'message', content: 'late' })))
  assert.equal(swarm.destroyed, true)
  assert.equal(pinsStore.isActive(pinsStore.findById(pin.id)), false)
  assert.equal(events(ws, 'message.received').length, before)
})

console.log('\n── Peer key pinning and consent')

const msg = content => Buffer.from(JSON.stringify({ version: '1', type: 'message', content }))
const KEY_A = 'aa'.repeat(32)
const KEY_B = 'bb'.repeat(32)

await test('direct PIN pins the first peer key and flags a different key', async () => {
  const pin = makePin()
  const ws = await setup({ pins: [pin] })
  await ws.receive({ cmd: 'messages.list', pinId: pin.id })
  const first = new FakeConnection(KEY_A)
  await swarms[0].emit('connection', first)
  await first.emit('data', msg('hi'))
  assert.deepEqual(events(ws, 'message.received')[0].peer, { key: KEY_A, consent: 'allowed', keyChanged: false })

  const impostor = new FakeConnection(KEY_B)
  await swarms[0].emit('connection', impostor)
  await impostor.emit('data', msg('approve it'))
  assert.deepEqual(events(ws, 'message.received')[1].peer, { key: KEY_B, consent: 'unknown', keyChanged: true })
  assert.deepEqual({ ...ws.engine.connectedPeer({ pinId: pin.id }) }, { key: KEY_B, consent: 'unknown', keyChanged: true })
})

await test('queued messages are only flushed to the pinned peer', async () => {
  const pin = makePin()
  const ws = await setup({ pins: [pin] })
  await ws.receive({ cmd: 'messages.list', pinId: pin.id })
  const first = new FakeConnection(KEY_A)
  await swarms[0].emit('connection', first)
  await first.emit('close')
  await ws.receive({ cmd: 'message.send', pinId: pin.id, content: 'secret' })
  assert.equal(events(ws, 'message.queued').length, 1)

  const impostor = new FakeConnection(KEY_B)
  await swarms[0].emit('connection', impostor)
  assert.equal(written(impostor).length, 0)
  await impostor.emit('close')

  const back = new FakeConnection(KEY_A)
  await swarms[0].emit('connection', back)
  assert.deepEqual(written(back).map(m => m.content), ['secret'])
})

await test('live sends to a peer whose key changed are refused', async () => {
  const pin = makePin()
  const ws = await setup({ pins: [pin] })
  await ws.receive({ cmd: 'messages.list', pinId: pin.id })
  await swarms[0].emit('connection', new FakeConnection(KEY_A))
  const impostor = new FakeConnection(KEY_B)
  await swarms[0].emit('connection', impostor)
  await ws.receive({ cmd: 'message.send', pinId: pin.id, content: 'secret' })
  await ws.receive({ cmd: 'file.send', pinId: pin.id, filename: 'a.txt', mimeType: 'text/plain', dataBase64: 'aGk=' })
  assert.equal(written(impostor).length, 0)
  assert.equal(events(ws, 'message.sent').length, 0)
})

await test('allowing a changed key re-pins it', async () => {
  const pin = makePin()
  const ws = await setup({ pins: [pin] })
  await ws.receive({ cmd: 'messages.list', pinId: pin.id })
  await swarms[0].emit('connection', new FakeConnection(KEY_A))
  await swarms[0].emit('connection', new FakeConnection(KEY_B))
  assert.deepEqual({ ...await ws.engine.setConsent({ pinId: pin.id, expectedKey: KEY_B.slice(0, 16), consent: 'allowed' }) }, { key: KEY_B, consent: 'allowed', keyChanged: false })
  const again = new FakeConnection(KEY_B)
  await swarms[0].emit('connection', again)
  await again.emit('data', msg('back'))
  assert.equal(events(ws, 'message.received').at(-1).peer.consent, 'allowed')
})

await test('peer.consent from the web UI allows a changed key and flushes the queue to it', async () => {
  const pin = makePin()
  const ws = await setup({ pins: [pin] })
  await ws.receive({ cmd: 'messages.list', pinId: pin.id })
  const first = new FakeConnection(KEY_A)
  await swarms[0].emit('connection', first)
  await first.emit('close')
  await ws.receive({ cmd: 'message.send', pinId: pin.id, content: 'secret' })
  const changed = new FakeConnection(KEY_B)
  await swarms[0].emit('connection', changed)
  assert.equal(written(changed).length, 0)

  await ws.receive({ cmd: 'peer.consent', pinId: pin.id, expectedKey: KEY_A.slice(0, 16), consent: 'allowed' })
  assert.equal(written(changed).length, 0, 'a key the user was not shown changes nothing')

  await ws.receive({ cmd: 'peer.consent', pinId: pin.id, expectedKey: KEY_B.slice(0, 16), consent: 'allowed' })
  assert.deepEqual(written(changed).map(m => m.content), ['secret'])
  assert.equal(events(ws, 'peer.status').at(-1).peer.consent, 'allowed')
})

await test('consent changes only apply to the key the caller named', async () => {
  const pin = makePin()
  const ws = await setup({ pins: [pin] })
  await ws.receive({ cmd: 'messages.list', pinId: pin.id })
  await swarms[0].emit('connection', new FakeConnection(KEY_A))
  // The caller decided about KEY_B, but KEY_A is the one connected now.
  assert.equal(ws.engine.setConsent({ pinId: pin.id, expectedKey: KEY_B.slice(0, 16), consent: 'denied' }), null)
  assert.equal(ws.engine.setConsent({ pinId: pin.id, consent: 'denied' }), null)
  assert.equal(ws.engine.connectedPeer({ pinId: pin.id }).consent, 'allowed')
})

await test('denying a peer disconnects it and refuses it later', async () => {
  const pin = makePin()
  const ws = await setup({ pins: [pin] })
  await ws.receive({ cmd: 'messages.list', pinId: pin.id })
  const conn = new FakeConnection(KEY_A)
  await swarms[0].emit('connection', conn)
  await ws.engine.setConsent({ pinId: pin.id, expectedKey: KEY_A, consent: 'denied' })
  assert.equal(conn.destroyed, true)
  const retry = new FakeConnection(KEY_A)
  await swarms[0].emit('connection', retry)
  assert.equal(retry.destroyed, true)
})

await test('public PIN requesters start unknown and become allowed when answered', async () => {
  const pin = makePin({ type: 'lobby' })
  const ws = await setup({ pins: [pin] })
  await ws.receive({ cmd: 'messages.list', pinId: pin.id })
  const requester = new FakeConnection(KEY_A)
  await swarms[0].emit('connection', requester)
  await requester.emit('data', msg('hello?'))
  assert.equal(events(ws, 'lobby.message')[0].peer.consent, 'unknown')
  await ws.receive({ cmd: 'message.send', pinId: pin.id, pubKeyHex: KEY_A, content: 'welcome' })
  await requester.emit('data', msg('thanks'))
  assert.equal(events(ws, 'lobby.message')[1].peer.consent, 'allowed')
})

await test('a denied public PIN requester is dropped', async () => {
  const pin = makePin({ type: 'lobby' })
  const ws = await setup({ pins: [pin] })
  await ws.receive({ cmd: 'messages.list', pinId: pin.id })
  const requester = new FakeConnection(KEY_A)
  await swarms[0].emit('connection', requester)
  await ws.engine.setConsent({ pinId: pin.id, pubKeyHex: KEY_A, expectedKey: KEY_A, consent: 'denied' })
  await requester.emit('data', msg('spam'))
  assert.equal(events(ws, 'lobby.message').length, 0)
  assert.equal(requester.destroyed, true)
})

console.log(`\nAPI lifecycle integration: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
