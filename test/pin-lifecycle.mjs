import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import ts from 'typescript'
import { DURATION_RE, durationMs, parseExpiry } from '../src/core/expiry.js'
import { combineStates } from '../src/core/network-check.js'
import * as uri from '../src/core/uri.js'
import * as legacyAck from '../src/core/legacy-ack.js'
import * as pushCap from '../src/core/push-cap.js'
import * as peerName from '../src/core/peer-name.js'
import * as label from '../src/core/label.js'
import * as fileName from '../src/core/file-name.js'
import { RECEIVE_LIMITS } from '../src/core/receive-limits.js'

// The real trust store and the shared admission rule, in a temporary home.
const trustHome = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-lifecycle-'))
process.env.ZX0_HOME = trustHome
const trustStore = await import('../src/storage/trust.js')
const peerGate = await import('../src/core/peer-gate.js')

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

function generatePin(length = 16) {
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
  constructor(pubKeyHex = '0011223344556677'.repeat(4)) {
    super()
    this.remotePublicKey = Buffer.from(pubKeyHex, 'hex')
    this.writes = []
    this.destroyed = false
    // As swarm.js hands over a connection whose peer proved it knows a long PIN.
    this.proof = 'proven'
    this.proven = true
    this.pinStrong = true
    this.viaRelay = false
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

function createMessage(content, id = null) {
  return JSON.stringify({ version: '1', type: 'message', ...(id ? { id } : {}), content, timestamp: Date.now() })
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
  append: ({ type, pinId = null, pinValueHash = null, theirNumber = null, pin = null, peer = null, content, localId = null }) => {
    const item = {
      id: localId || nextId('queue'),
      type,
      pinId,
      pinValueHash,
      theirNumber,
      pin,
      ...(peer ? { peer } : {}),
      content,
      timestamp: Date.now(),
      expiresAt: Date.now() + 72 * 3_600_000
    }
    state.queue.push(item)
    return item
  },
  remove: id => {
    const before = state.queue.length
    state.queue = state.queue.filter(item => item.id !== id)
    return state.queue.length < before
  },
  watch: () => () => {},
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
  },
  removeContact: (theirNumber, pin) => {
    const before = state.queue.length
    state.queue = state.queue.filter(item => !(item.type === 'contact' && item.theirNumber === theirNumber && item.pin === pin))
    return before - state.queue.length
  }
}

const messagesStore = {
  list: (pinValue, limit = 100, pubKeyHex = null) =>
    (state.messages.get(messageKey(pinValue, pubKeyHex)) || []).slice(-limit),
  listLobbyThreads: () => [],
  listContact: (id, limit = 100) => (state.messages.get(`contact:${id}`) || []).slice(-limit),
  appendContact: (id, message) => {
    state.messages.set(`contact:${id}`, [...(state.messages.get(`contact:${id}`) || []), { id: nextId('message'), timestamp: Date.now(), ...message }])
  },
  removeContact: id => { state.messages.delete(`contact:${id}`) },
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
  findById: id => state.contacts.find(contact => contact.id === id) || null,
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

// In-memory seen-id store (ADR 0010) with the same interface as src/storage/seen-legacy.js.
const seenRecords = new Map()
const seenStore = {
  has: (channel, id) => seenRecords.get(channel)?.includes(id) ?? false,
  add: (channel, id) => seenRecords.set(channel, [...(seenRecords.get(channel) || []), id]),
  dropPrefix: prefix => { for (const key of [...seenRecords.keys()]) if (key.startsWith(prefix)) seenRecords.delete(key) }
}

// Names peers gave themselves (docs/adr/0017), kept in a scratch directory; my own name.
const namesDir = path.join(trustHome, 'names')
const peerNames = peerName.createNameStore({ fsImpl: fs, pathImpl: path, baseDir: () => namesDir })
const profile = { name: '' }

const stubs = {
  '../core/swarm.js': {
    createSwarm: () => new FakeSwarm(),
    openChannel: (topic, proof, onConnection) => { const swarm = new FakeSwarm(); swarm.on('connection', onConnection); return swarm },
    keepAnnounced: (swarm, session) => session
  },
  '../core/label.js': label,
  '../core/file-name.js': fileName,
  '../core/network-check.js': { combineStates },
  '../core/relay-setting.js': { publicRelays: () => null },
  '../core/channel.js': { channelSecret },
  '../core/pin-proof.js': { pinProof: () => null },
  '../core/message.js': { createMessage, createFileMessage, createPinMigrate, parseMessage },
  '../core/pin.js': { generatePin, PIN_LENGTH: 16 },
  '../core/expiry.js': { scheduleAt, DURATION_RE, durationMs, parseExpiry },
  '../core/uri.js': uri,
  '../core/identity.js': { generateNumber: () => '0x0-999-9999-9999' },
  '../storage/identity.js': identityStore,
  '../storage/pins.js': pinsStore,
  '../storage/messages.js': messagesStore,
  '../storage/contacts.js': contactsStore,
  '../storage/queue.js': queueStore,
  '../storage/trust.js': trustStore,
  '../core/peer-gate.js': peerGate,
  '../core/legacy-ack.js': legacyAck,
  // As src/core/lobby-replies.js, on the stores above.
  '../core/lobby-replies.js': {
    KEY_RE: /^[0-9a-f]{64}$/,
    queueReply: (pin, peer, content, localId = null) => queueStore.append({ type: 'pin', pinId: pin.id, pinValueHash: pin.valueHash, peer, content, localId }),
    replySender: (pin, peer, { onDelivered = () => {}, setTimer } = {}) => legacyAck.createAckSender({
      pending: () => state.queue.filter(i => i.type === 'pin' && i.pinId === pin.id && i.pinValueHash === pin.valueHash && i.peer === peer),
      encode: item => createMessage(item.content, item.id),
      delivered: (item, info) => {
        if (queueStore.remove(item.id)) messagesStore.append(pin.value, { from: state.identity?.number ?? '', content: item.content, isMine: true, pubKeyHex: peer.slice(0, 16), timestamp: item.timestamp, localId: item.id })
        onDelivered(item, info)
      },
      ...(setTimer ? { setTimer } : {})
    })
  },
  '../storage/seen-legacy.js': seenStore,
  '../core/push-cap.js': pushCap,
  '../core/push-notify.js': { pushSendingEnabled: () => false, sendNotify: () => false },
  '../storage/push-caps.js': { get: () => null, apply: () => false, dropPrefix: () => {} },
  '../storage/push-woken.js': { lastWoken: () => null, recordWoken: () => {}, forget: () => {} },
  '../core/peer-name.js': peerName,
  '../storage/peer-names.js': peerNames,
  '../core/receive-limits.js': { RECEIVE_LIMITS },
  // Public PIN intake limits are tested in receive-limits.mjs; here everyone has room.
  '../core/public-pin-intake.js': { roomForRequester: () => true, mayKeepFrom: () => true },
  '../storage/profile.js': { myName: () => profile.name }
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
  fs.rmSync(path.join(trustHome, 'trust.json'), { force: true })
  seenRecords.clear()
  fs.rmSync(namesDir, { recursive: true, force: true })
  profile.name = ''
  const ws = new FakeWebSocket()
  ws.engine = createApiHandler(ws)
  await flush()
  return ws
}

function events(ws, name) {
  return ws.sent.filter(event => event.event === name)
}

// Frames written to a connection, without the capability hello (ADR 0010) and the name (ADR 0017)
// every connection starts with.
function written(conn) {
  return conn.writes.map(raw => JSON.parse(raw.toString())).filter(frame => frame.type !== 'hello' && frame.type !== 'name')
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
  await ws.receive({ cmd: 'pin.create', value: 'a1b2c3d4e5f60718', type: 'direct' })
  const created = events(ws, 'pin.created')[0]?.data
  assert.equal(created?.value, 'a1b2c3d4e5f60718')
  assert.equal(pinsStore.findById(created.id)?.value, 'a1b2c3d4e5f60718')
})

await test('pin.create refuses a requested value shorter than 16 characters', async () => {
  const ws = await setup()
  await ws.receive({ cmd: 'pin.create', value: 'a1b2c3', type: 'direct' })
  assert.equal(events(ws, 'pin.created').length, 0)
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

async function openPin() {
  const pin = makePin()
  const ws = await setup({ pins: [pin] })
  await ws.receive({ cmd: 'messages.list', pinId: pin.id })
  return { pin, ws }
}
const settle = () => new Promise(resolve => setTimeout(resolve, 5))

for (const order of ['second', 'first after a restart']) {
  await test(`another device connecting ${order} gets nothing, is not heard and is reported by key only`, async () => {
    const { pin, ws } = await openPin()
    const known = new FakeConnection(KEY_A)
    await swarms[0].emit('connection', known)
    await known.emit('data', msg('hi'))
    assert.deepEqual({ ...events(ws, 'message.received')[0].peer }, { key: KEY_A, consent: 'allowed', keyChanged: false, how: 'proof' })
    if (order !== 'second') await known.emit('close')

    const other = new FakeConnection(KEY_B)
    await swarms[0].emit('connection', other)
    await other.emit('data', msg('approve it'))
    assert.equal(other.writes.length, 0, 'not even a hello')
    assert.equal(other.destroyed, true)
    assert.equal(events(ws, 'message.received').length, 1)
    assert.deepEqual(events(ws, 'peer.waiting'), [{ event: 'peer.waiting', pinId: pin.id, key: KEY_B }])
    assert.equal(JSON.stringify(ws.sent).includes('approve it'), false)
    const { key, knownConnected } = ws.engine.waitingDevice({ pinId: pin.id })
    assert.deepEqual([key, knownConnected], [KEY_B, order === 'second'])

    const last = events(ws, 'peer.status').at(-1)
    if (order === 'second') {
      // The known device keeps its place.
      assert.equal(last.status, 'connected')
      assert.equal(ws.engine.connectedPeer({ pinId: pin.id }).key, KEY_A)
      await ws.receive({ cmd: 'message.send', pinId: pin.id, content: 'secret' })
      assert.deepEqual(written(known).map(m => m.content), ['secret'])
      await known.emit('close')
      assert.equal(events(ws, 'peer.status').at(-1).status, 'changed')
    } else {
      assert.deepEqual(last, { event: 'peer.status', pinId: pin.id, status: 'changed', peer: { key: KEY_B, consent: 'unknown', keyChanged: true } })
    }
    const back = new FakeConnection(KEY_A)
    await swarms[0].emit('connection', back)
    assert.equal(ws.engine.waitingDevice({ pinId: pin.id }), null, 'the known device is back: nothing to decide')
    assert.equal(events(ws, 'peer.status').at(-1).status, 'connected')
  })
}

await test('queued messages wait for the known device', async () => {
  const { pin, ws } = await openPin()
  const first = new FakeConnection(KEY_A)
  await swarms[0].emit('connection', first)
  await first.emit('close')
  await ws.receive({ cmd: 'message.send', pinId: pin.id, content: 'secret' })
  const other = new FakeConnection(KEY_B)
  await swarms[0].emit('connection', other)
  assert.equal(other.writes.length, 0)
  const back = new FakeConnection(KEY_A)
  await swarms[0].emit('connection', back)
  assert.deepEqual(written(back).map(m => m.content), ['secret'])
})

await test('peer.consent: only the exact waiting key is let in; it replaces the old device and gets the queue', async () => {
  const { pin, ws } = await openPin()
  const first = new FakeConnection(KEY_A)
  await swarms[0].emit('connection', first)
  await first.emit('close')
  await ws.receive({ cmd: 'message.send', pinId: pin.id, content: 'secret' })
  await swarms[0].emit('connection', new FakeConnection(KEY_B))

  for (const expectedKey of ['cc'.repeat(32), KEY_B.slice(0, 16), '', undefined]) {
    assert.equal(ws.engine.setConsent({ pinId: pin.id, expectedKey, consent: 'allowed' }), null)
  }
  await settle()
  assert.equal(swarms.length, 1, 'nothing changed')
  assert.equal(ws.engine.waitingDevice({ pinId: pin.id }).key, KEY_B)

  await ws.receive({ cmd: 'peer.consent', pinId: pin.id, expectedKey: KEY_B, consent: 'allowed' })
  await settle()
  assert.equal(swarms[0].destroyed, true)
  assert.equal(swarms.length, 2, 'the channel starts over for the new device')
  assert.equal(ws.engine.waitingDevice({ pinId: pin.id }), null)
  const now = new FakeConnection(KEY_B)
  await swarms[1].emit('connection', now)
  assert.deepEqual(written(now).map(m => m.content), ['secret'])
  const old = new FakeConnection(KEY_A)
  await swarms[1].emit('connection', old)
  assert.equal(old.writes.length, 0)
})

await test('denying a waiting device keeps it out for good and leaves the known one alone', async () => {
  const { pin, ws } = await openPin()
  const first = new FakeConnection(KEY_A)
  await swarms[0].emit('connection', first)
  await first.emit('close')
  await swarms[0].emit('connection', new FakeConnection(KEY_B))
  assert.equal(ws.engine.setConsent({ pinId: pin.id, expectedKey: KEY_B, consent: 'denied' }).consent, 'denied')
  assert.equal(events(ws, 'peer.status').at(-1).status, 'disconnected')
  const again = new FakeConnection(KEY_B)
  await swarms[0].emit('connection', again)
  assert.equal(again.destroyed, true)
  assert.equal(ws.engine.waitingDevice({ pinId: pin.id }), null, 'and is not reported again')
  assert.equal(events(ws, 'peer.waiting').length, 1)
  const back = new FakeConnection(KEY_A)
  await swarms[0].emit('connection', back)
  assert.equal(back.destroyed, false)
})

await test('consent changes only apply to the key the caller named', async () => {
  const { pin, ws } = await openPin()
  await swarms[0].emit('connection', new FakeConnection(KEY_A))
  // The caller decided about KEY_B, but KEY_A is the one connected now.
  assert.equal(ws.engine.setConsent({ pinId: pin.id, expectedKey: KEY_B, consent: 'denied' }), null)
  assert.equal(ws.engine.setConsent({ pinId: pin.id, expectedKey: KEY_A.slice(0, 16), consent: 'denied' }), null)
  assert.equal(ws.engine.setConsent({ pinId: pin.id, consent: 'denied' }), null)
  assert.equal(ws.engine.connectedPeer({ pinId: pin.id }).consent, 'allowed')
})

await test('a contact: same rules, and the status survives looking again', async () => {
  const ws = await setup()
  const contact = await ws.engine.dispatch({ cmd: 'chat.start', theirNumber: '0x0-111-2222-3333', theirPin: 'abcdef' })
  const known = new FakeConnection(KEY_A)
  await swarms[0].emit('connection', known)
  const other = new FakeConnection(KEY_B)
  await swarms[0].emit('connection', other)
  await other.emit('data', msg('hello'))
  assert.equal(other.writes.length, 0)
  assert.equal(events(ws, 'contact.message.received').length, 0)
  assert.equal(ws.engine.isConnected({ contactId: contact.id }), true)
  await known.emit('close')
  assert.equal(events(ws, 'peer.status').at(-1).status, 'changed')
  assert.ok(ws.engine.setConsent({ contactId: contact.id, expectedKey: KEY_B, consent: 'allowed' }))
  await settle()
  const now = new FakeConnection(KEY_B)
  await swarms[1].emit('connection', now)
  await now.emit('data', msg('it is me'))
  assert.equal(events(ws, 'contact.message.received').at(-1).data.content, 'it is me')
  await ws.close()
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

console.log('\n── Delivery receipts (ADR 0010)')

const helloFrame = Buffer.from(JSON.stringify({ version: '1', type: 'hello', v: 1, features: ['ack'] }))
const ackFrame = id => Buffer.from(JSON.stringify({ version: '1', type: 'ack', id }))
const idMsg = (content, id) => Buffer.from(JSON.stringify({ version: '1', type: 'message', id, content }))

await test('every connection starts with a capability hello', async () => {
  const pin = makePin()
  const ws = await setup({ pins: [pin] })
  await ws.receive({ cmd: 'messages.list', pinId: pin.id })
  const conn = new FakeConnection(KEY_A)
  await swarms[0].emit('connection', conn)
  assert.deepEqual(JSON.parse(conn.writes[0].toString()), { version: '1', type: 'hello', v: 1, features: ['ack'] })
})

await test('a PIN message stays queued until the peer ACKs its id', async () => {
  const pin = makePin()
  const ws = await setup({ pins: [pin] })
  await ws.receive({ cmd: 'messages.list', pinId: pin.id })
  const conn = new FakeConnection(KEY_A)
  await swarms[0].emit('connection', conn)
  await conn.emit('data', helloFrame)
  const result = await ws.engine.dispatch({ cmd: 'message.send', pinId: pin.id, content: 'ship it', localId: 'local-0001' })
  assert.deepEqual({ ...result }, { status: 'sent', localId: 'local-0001' })
  assert.deepEqual(written(conn).map(f => [f.type, f.id, f.content]), [['message', 'local-0001', 'ship it']])
  assert.equal(events(ws, 'message.delivered').length, 0)
  assert.equal(state.queue.length, 1, 'kept in the outbox until ACKed')
  await ws.receive({ cmd: 'messages.list', pinId: pin.id })
  const listed = events(ws, 'messages.list').at(-1).data
  assert.deepEqual(listed.map(m => [m.content, m.status]), [['ship it', 'queued']], 'listed once, as queued')

  await conn.emit('data', ackFrame('local-0001'))
  assert.deepEqual(events(ws, 'message.delivered').map(e => [e.localId, e.acked]), [['local-0001', true]])
  assert.equal(state.queue.length, 0)
  assert.equal(ws.engine.deliveryStatus('local-0001'), 'delivered')
  await ws.receive({ cmd: 'messages.list', pinId: pin.id })
  const after = events(ws, 'messages.list').at(-1).data
  assert.deepEqual(after.map(m => [m.content, m.isMine, m.localId, m.status]), [['ship it', true, 'local-0001', undefined]])
})

await test('an unACKed PIN message is resent with the same id after a reconnect', async () => {
  const pin = makePin()
  const ws = await setup({ pins: [pin] })
  await ws.receive({ cmd: 'messages.list', pinId: pin.id })
  const first = new FakeConnection(KEY_A)
  await swarms[0].emit('connection', first)
  await first.emit('data', helloFrame)
  await ws.receive({ cmd: 'message.send', pinId: pin.id, content: 'again?', localId: 'local-0002' })
  await first.emit('close')
  const second = new FakeConnection(KEY_A)
  await swarms[0].emit('connection', second)
  assert.deepEqual(written(second).map(f => f.id), ['local-0002'])
  await second.emit('data', ackFrame('local-0002'))
  assert.equal(events(ws, 'message.delivered').length, 1)
  assert.equal(state.messages.get(`${pin.value}\u0000`).filter(m => m.isMine).length, 1)
})

await test('incoming messages with an id are ACKed and stored once', async () => {
  const pin = makePin()
  const ws = await setup({ pins: [pin] })
  await ws.receive({ cmd: 'messages.list', pinId: pin.id })
  const conn = new FakeConnection(KEY_A)
  await swarms[0].emit('connection', conn)
  await conn.emit('data', idMsg('hi', 'peer-0001'))
  const again = new FakeConnection(KEY_A)
  await swarms[0].emit('connection', again)
  await again.emit('data', idMsg('hi', 'peer-0001'))
  assert.equal(events(ws, 'message.received').length, 1)
  assert.deepEqual(written(conn), [{ version: '1', type: 'ack', id: 'peer-0001' }])
  assert.deepEqual(written(again), [{ version: '1', type: 'ack', id: 'peer-0001' }])
  // Older senders (no id) get no ACK and are stored as before.
  await again.emit('data', msg('old style'))
  assert.equal(events(ws, 'message.received').length, 2)
  assert.equal(written(again).length, 1)
})

await test('a contact message is delivered on ACK and announced as contact.message.sent', async () => {
  const ws = await setup()
  const contact = await ws.engine.dispatch({ cmd: 'chat.start', theirNumber: '0x0-111-2222-3333', theirPin: 'abcdef' })
  const conn = new FakeConnection(KEY_A)
  await swarms[0].emit('connection', conn)
  await conn.emit('data', helloFrame)
  const result = await ws.engine.dispatch({ cmd: 'contact.message.send', contactId: contact.id, content: 'hello', localId: 'local-0003' })
  assert.deepEqual({ ...result }, { status: 'sent', localId: 'local-0003' })
  assert.equal(events(ws, 'contact.message.sent').length, 0)
  await conn.emit('data', ackFrame('local-0003'))
  const sent = events(ws, 'contact.message.sent')
  assert.deepEqual(sent.map(e => [e.localId, e.acked, e.data.content]), [['local-0003', true, 'hello']])
  assert.equal(state.queue.length, 0)
  // An incoming contact message with an id is ACKed.
  await conn.emit('data', idMsg('reply', 'peer-0002'))
  assert.deepEqual(written(conn).filter(f => f.type === 'ack'), [{ version: '1', type: 'ack', id: 'peer-0002' }])
})

await test('a public PIN says hello and ACKs requesters but stores repeats once', async () => {
  const pin = makePin({ type: 'lobby' })
  const ws = await setup({ pins: [pin] })
  await ws.receive({ cmd: 'messages.list', pinId: pin.id })
  const requester = new FakeConnection(KEY_A)
  await swarms[0].emit('connection', requester)
  assert.equal(JSON.parse(requester.writes[0].toString()).type, 'hello')
  await requester.emit('data', idMsg('may I?', 'peer-0003'))
  await requester.emit('data', idMsg('may I?', 'peer-0003'))
  assert.equal(events(ws, 'lobby.message').length, 1)
  assert.equal(written(requester).filter(f => f.type === 'ack').length, 2)
})

await test('a reply on a public PIN waits for the requester, keeps them on the PIN, and leaves on their receipt', async () => {
  const pin = makePin({ type: 'lobby' })
  const ws = await setup({ pins: [pin] })
  await ws.receive({ cmd: 'messages.list', pinId: pin.id })
  const pinsBefore = state.pins.length
  const result = await ws.engine.dispatch({ cmd: 'message.send', pinId: pin.id, pubKeyHex: KEY_A, content: 'see you', localId: 'local-0200' })
  assert.equal(result.status, 'queued')
  assert.equal(state.pins.length, pinsBefore, 'no other PIN (ADR 0013: no move)')
  assert.equal(state.queue.filter(i => i.peer === KEY_A).length, 1)
  assert.equal(events(ws, 'lobby.migrated').length, 0)

  const requester = new FakeConnection(KEY_A)
  await swarms[0].emit('connection', requester)
  await requester.emit('data', helloFrame)
  const reply = written(requester).find(f => f.type === 'message')
  assert.equal(reply?.id, 'local-0200')
  assert.ok(!written(requester).some(f => f.type === 'pin_migrate'))
  await requester.emit('data', ackFrame('local-0200'))
  assert.equal(state.queue.length, 0)
  assert.equal(ws.engine.deliveryOutcome('local-0200'), 'delivered')
  assert.equal(messagesStore.list(pin.value, 100, KEY_A.slice(0, 16)).filter(m => m.isMine).length, 1)
})

console.log('\n── Names people give themselves (ADR 0017)')

const nameFrame = name => Buffer.from(JSON.stringify({ version: '1', type: 'name', name }))
const frames = conn => conn.writes.map(raw => JSON.parse(raw.toString()))

await test('my name goes out after the hello, before anything queued, only to the admitted device', async () => {
  const { pin, ws } = await openPin()
  profile.name = 'Eiji'
  await ws.receive({ cmd: 'message.send', pinId: pin.id, content: 'queued first' })
  const conn = new FakeConnection(KEY_A)
  await swarms[0].emit('connection', conn)
  assert.deepEqual(frames(conn).map(f => f.type), ['hello', 'name', 'message'])
  assert.equal(frames(conn)[1].name, 'Eiji')
  const other = new FakeConnection(KEY_B)
  await swarms[0].emit('connection', other)
  assert.equal(other.writes.length, 0, 'another device gets nothing, not even the name')
})

await test('a name from the known device comes with its messages; another device cannot set one', async () => {
  const { pin, ws } = await openPin()
  const conn = new FakeConnection(KEY_A)
  await swarms[0].emit('connection', conn)
  await conn.emit('data', nameFrame('  Alice 🌸 '))
  assert.deepEqual(events(ws, 'peer.name').map(e => [e.pinId, e.key, e.claimedName]), [[pin.id, KEY_A, 'Alice 🌸']])
  await conn.emit('data', idMsg('hi', 'peer-0101'))
  assert.equal(events(ws, 'message.received').at(-1).claimedName, 'Alice 🌸')
  assert.equal(ws.engine.peerName({ pinId: pin.id }), 'Alice 🌸')
  // Line breaks, direction overrides, too long: ignored, the old name stays.
  for (const bad of ['a\nb', 'x'.repeat(26), 7]) await conn.emit('data', nameFrame(bad))
  assert.equal(ws.engine.peerName({ pinId: pin.id }), 'Alice 🌸')
  assert.equal(events(ws, 'peer.name').length, 1)
  // A device that was turned away says nothing that counts.
  const other = new FakeConnection(KEY_B)
  await swarms[0].emit('connection', other)
  await other.emit('data', nameFrame('Mallory'))
  assert.equal(ws.engine.peerName({ pinId: pin.id }), 'Alice 🌸')
  assert.equal(ws.engine.peerName({ pinId: pin.id, key: KEY_B }), '')
  // An empty name clears it.
  await conn.emit('data', nameFrame(''))
  assert.equal(ws.engine.peerName({ pinId: pin.id }), '')
})

await test('a new device does not inherit the old one\'s name; revoking the PIN forgets it', async () => {
  const { pin, ws } = await openPin()
  const first = new FakeConnection(KEY_A)
  await swarms[0].emit('connection', first)
  await first.emit('data', nameFrame('Alice'))
  await first.emit('close')
  await swarms[0].emit('connection', new FakeConnection(KEY_B))
  await ws.receive({ cmd: 'peer.consent', pinId: pin.id, expectedKey: KEY_B, consent: 'allowed' })
  await settle()
  const now = new FakeConnection(KEY_B)
  await swarms[1].emit('connection', now)
  assert.equal(ws.engine.peerName({ pinId: pin.id }), '')
  await now.emit('data', idMsg('new phone', 'peer-0102'))
  assert.equal(events(ws, 'message.received').at(-1).claimedName, '')
  await now.emit('data', nameFrame('Alice'))
  assert.equal(ws.engine.peerName({ pinId: pin.id }), 'Alice')
  await ws.receive({ cmd: 'pin.revoke', pinId: pin.id })
  await settle()
  assert.equal(peerNames.get(`pin:${pin.id}:${pin.valueHash}`), '')
})

await test('chat.start takes the address as typed; contact.remove drops what is queued to it', async () => {
  const ws = await setup()
  const contact = await ws.engine.dispatch({ cmd: 'chat.start', theirNumber: ' ０ｘ０－１１１－２２２２－４４４４ ', theirPin: 'ABCDEF' })
  assert.equal(contact.theirNumber, '0x0-111-2222-4444')
  assert.equal(contact.theirPin, 'abcdef')
  const other = await ws.engine.dispatch({ cmd: 'chat.start', theirNumber: '0x0-111-2222-5555', theirPin: 'abcdef' })
  await ws.engine.dispatch({ cmd: 'contact.message.send', contactId: contact.id, content: 'to be dropped' })
  await ws.engine.dispatch({ cmd: 'contact.message.send', contactId: other.id, content: 'stays' })
  assert.equal(state.queue.length, 2)
  await ws.receive({ cmd: 'contact.remove', contactId: contact.id })
  assert.deepEqual(state.queue.map(item => item.content), ['stays'])
})

await test('contacts and public PIN requesters: names both ways', async () => {
  const ws = await setup()
  profile.name = 'Agent 7'
  const contact = await ws.engine.dispatch({ cmd: 'chat.start', theirNumber: '0x0-111-2222-3333', theirPin: 'abcdef' })
  const conn = new FakeConnection(KEY_A)
  await swarms[0].emit('connection', conn)
  assert.deepEqual(frames(conn).slice(0, 2).map(f => [f.type, f.name]), [['hello', undefined], ['name', 'Agent 7']])
  await conn.emit('data', nameFrame('Bob'))
  await conn.emit('data', idMsg('yo', 'peer-0103'))
  assert.equal(events(ws, 'contact.message.received').at(-1).claimedName, 'Bob')
  assert.equal(ws.engine.peerName({ contactId: contact.id }), 'Bob')
  await ws.receive({ cmd: 'contact.remove', contactId: contact.id })
  assert.equal(peerNames.get(`contact:${contact.id}`), '')

  const pin = makePin({ type: 'lobby', value: 'lobby1' })
  const lobby = await setup({ pins: [pin] })
  profile.name = 'Shop'
  await lobby.receive({ cmd: 'messages.list', pinId: pin.id })
  const requester = new FakeConnection(KEY_B)
  await swarms.at(-1).emit('connection', requester)
  assert.deepEqual(frames(requester).slice(0, 2).map(f => [f.type, f.name]), [['hello', undefined], ['name', 'Shop']])
  await requester.emit('data', nameFrame('Carol'))
  await requester.emit('data', idMsg('hello shop', 'peer-0104'))
  assert.equal(events(lobby, 'lobby.message').at(-1).claimedName, 'Carol')
  assert.equal(lobby.engine.peerName({ pinId: pin.id, pubKeyHex: KEY_B }), 'Carol')
})

console.log('\n── Web UI fixes')

await test('a bad expiry or a failing command is ignored, and nothing is created', async () => {
  const ws = await setup()
  for (const expiry of [5, 'garbage', { a: 1 }, ['24h']]) await ws.receive({ cmd: 'pin.create', expiry })
  await ws.receive(null)
  assert.equal(events(ws, 'pin.created').length, 0)
  assert.equal(state.pins.length, 0)
  await ws.receive({ cmd: 'pin.create', expiry: '24h' })
  assert.equal(events(ws, 'pin.created').length, 1)
})

await test('public PIN: a reply to a connected requester goes out at once, on the same PIN', async () => {
  const pin = makePin({ type: 'lobby' })
  const ws = await setup({ pins: [pin] })
  await ws.receive({ cmd: 'messages.list', pinId: pin.id })
  const requester = new FakeConnection(KEY_A)
  await swarms[0].emit('connection', requester)
  await requester.emit('data', helloFrame)
  await ws.receive({ cmd: 'message.send', pinId: pin.id, pubKeyHex: KEY_A, content: 'welcome', localId: 'reply-0003' })
  assert.equal(swarms.length, 1, 'no other PIN to listen on (ADR 0013: no move)')
  assert.ok(!written(requester).some(f => f.type === 'pin_migrate'))
  assert.deepEqual(written(requester).filter(f => f.type === 'message').map(f => f.content), ['welcome'])
  await requester.emit('data', ackFrame('reply-0003'))
  assert.equal(events(ws, 'message.sent').at(-1).localId, 'reply-0003')
})

await test('public PIN: a web reply to a requester who left waits, and goes out when they are back', async () => {
  const pin = makePin({ type: 'lobby' })
  const ws = await setup({ pins: [pin] })
  await ws.receive({ cmd: 'messages.list', pinId: pin.id })
  const first = new FakeConnection(KEY_A)
  await swarms[0].emit('connection', first)
  await first.emit('close')
  await ws.receive({ cmd: 'message.send', pinId: pin.id, pubKeyHex: KEY_A, content: 'later', localId: 'reply-0001' })
  const queued = events(ws, 'message.queued').at(-1)
  assert.deepEqual([queued.localId, queued.shortKey, queued.data.content], ['reply-0001', KEY_A.slice(0, 16), 'later'])
  assert.equal(events(ws, 'message.sent').length, 0)
  const back = new FakeConnection(KEY_A)
  await swarms[0].emit('connection', back)
  await back.emit('data', helloFrame)
  await flush()
  assert.deepEqual(written(back).filter(f => f.type === 'message' || f.type === 'pin_migrate').map(f => f.type === 'message' ? f.content : f.type), ['later'])
  await back.emit('data', ackFrame('reply-0001'))
  assert.equal(events(ws, 'message.sent').at(-1).localId, 'reply-0001')
})

await test('public PIN: deny over the WebSocket keeps a requester out, with any reply waiting for them', async () => {
  const pin = makePin({ type: 'lobby' })
  const ws = await setup({ pins: [pin] })
  await ws.receive({ cmd: 'messages.list', pinId: pin.id })
  const requester = new FakeConnection(KEY_A)
  await swarms[0].emit('connection', requester)
  await ws.receive({ cmd: 'peer.consent', pinId: pin.id, pubKeyHex: KEY_A, expectedKey: KEY_A, consent: 'denied' })
  assert.equal(requester.destroyed, true, 'deny over the WebSocket reaches the requester')
  await requester.emit('data', msg('spam'))
  assert.equal(events(ws, 'lobby.message').length, 0)

  const other = new FakeConnection(KEY_B)
  await swarms[0].emit('connection', other)
  await other.emit('close')
  await ws.receive({ cmd: 'message.send', pinId: pin.id, pubKeyHex: KEY_B, content: 'never', localId: 'reply-0002' })
  await ws.receive({ cmd: 'peer.consent', pinId: pin.id, pubKeyHex: KEY_B, expectedKey: KEY_B, consent: 'denied' })
  const back = new FakeConnection(KEY_B)
  await swarms[0].emit('connection', back)
  await flush()
  assert.equal(back.destroyed, true)
  assert.ok(!written(back).some(f => f.content === 'never'))
  assert.equal(events(ws, 'message.sent').length, 0)
})

await test('contact: messages still in the outbox are listed as queued when the chat opens', async () => {
  const ws = await setup()
  const address = { cmd: 'chat.start', theirNumber: '0x0-111-2222-3333', theirPin: 'abcdef' }
  const contact = await ws.engine.dispatch(address)
  await ws.receive({ cmd: 'contact.message.send', contactId: contact.id, content: 'while away', localId: 'contact-0001' })
  assert.equal(events(ws, 'message.queued').at(-1).data.content, 'while away')
  await ws.receive(address)
  const listed = events(ws, 'contact.messages.list').at(-1).data
  assert.deepEqual(listed.map(m => [m.content, m.status, m.localId]), [['while away', 'queued', 'contact-0001']])
})

await test('answers to a request go to whoever asked when a reply function is given', async () => {
  const pin = makePin()
  const ws = await setup({ pins: [pin] })
  const answers = []
  await ws.engine.dispatch({ cmd: 'messages.list', pinId: pin.id }, { reply: (event, payload) => answers.push({ event, ...payload }) })
  assert.deepEqual(answers.map(a => a.event), ['messages.list'])
  assert.equal(events(ws, 'messages.list').length, 0)
})

console.log('\n── What others and the page may send')

await test('a file that arrives: only its name and type, cleaned, are kept and told; its body goes nowhere', async () => {
  for (const type of ['direct', 'lobby']) {
    const pin = makePin({ type })
    const ws = await setup({ pins: [pin] })
    await ws.receive({ cmd: 'messages.list', pinId: pin.id })
    const conn = new FakeConnection()
    await swarms[0].emit('connection', conn)
    const body = Buffer.from('SECRET-FILE-BODY').toString('base64')
    await conn.emit('data', Buffer.from(JSON.stringify({ version: '1', type: 'file', filename: '../../etc/photo\u202egpj.exe', mimeType: 'text/html; charset=utf-8', data: body })))
    await conn.emit('data', Buffer.from(JSON.stringify({ version: '1', type: 'file', filename: 'C:\\tmp\\a\u0007b\r\n.png', mimeType: 'IMAGE/PNG', data: body })))
    await conn.emit('data', Buffer.from(JSON.stringify({ version: '1', type: 'file', data: body })))
    const told = events(ws, type === 'lobby' ? 'lobby.file' : 'file.received')
    assert.deepEqual(told.map(e => ({ ...e.data, timestamp: 0 })), [
      { type: 'file', filename: 'photogpj.exe', isMine: false, timestamp: 0 },
      { type: 'file', filename: 'ab ⏎ .png', mimeType: 'image/png', isMine: false, timestamp: 0 },
      { type: 'file', filename: 'file', isMine: false, timestamp: 0 }
    ], type)
    assert.ok(!JSON.stringify(ws.sent).includes(body), 'the body is not handed on')
    const kept = [...state.messages.values()].flat().filter(m => m.type === 'file')
    assert.deepEqual(kept.map(m => [m.filename, m.mimeType]), [['photogpj.exe', undefined], ['ab ⏎ .png', 'image/png'], ['file', undefined]])
    assert.ok(!JSON.stringify(kept).includes(body) && !JSON.stringify(kept).includes('etc'))
  }
})

await test('commands that name a PIN or contact with anything but text change nothing', async () => {
  const pin = makePin()
  const ws = await setup({ pins: [pin] })
  const contact = await ws.engine.dispatch({ cmd: 'chat.start', theirNumber: '0x0-111-2222-3333', theirPin: 'abcdef', label: 'kept' })
  const before = JSON.stringify([state.pins, state.contacts])
  const sentBefore = ws.sent.length
  const odd = [{}, [], ['x'], 7, true, { toString: 'x' }, 'x'.repeat(65), '']
  for (const id of odd) {
    for (const cmd of ['pin.revoke', 'pin.rotate', 'pin.label', 'messages.list', 'message.send', 'file.send', 'lobby.list', 'lobby.thread', 'peer.consent']) {
      await ws.engine.dispatch({ cmd, pinId: id, label: 'x', content: 'x', consent: 'denied', expectedKey: KEY_A })
    }
    for (const cmd of ['contact.label', 'contact.remove', 'contact.message.send', 'peer.consent']) {
      await ws.engine.dispatch({ cmd, contactId: id, label: 'x', content: 'x', consent: 'denied', expectedKey: KEY_A })
    }
    // A good PIN id with a contact id that is not text, and the other way round.
    await ws.engine.dispatch({ cmd: 'pin.revoke', pinId: pin.id, contactId: id })
    await ws.engine.dispatch({ cmd: 'contact.remove', contactId: contact.id, pinId: id })
  }
  for (const msg of [null, 7, 'pin.revoke', [], [{ cmd: 'pin.revoke', pinId: pin.id }], { cmd: 7, pinId: pin.id }, { cmd: ['pin.revoke'], pinId: pin.id }, { pinId: pin.id }]) {
    await ws.engine.dispatch(msg)
  }
  assert.equal(JSON.stringify([state.pins, state.contacts]), before)
  assert.equal(ws.sent.length, sentBefore, 'and nothing is said')
})

await test('peer.consent takes a key as text only; a file to send must be a file', async () => {
  const pin = makePin()
  const ws = await setup({ pins: [pin] })
  await ws.receive({ cmd: 'messages.list', pinId: pin.id })
  const known = new FakeConnection(KEY_A)
  await swarms[0].emit('connection', known)
  for (const expectedKey of [undefined, null, {}, [KEY_A], 7, KEY_A.slice(0, 16), KEY_A.toUpperCase(), `${KEY_A}00`, '']) {
    assert.equal(await ws.engine.dispatch({ cmd: 'peer.consent', pinId: pin.id, expectedKey, consent: 'denied' }) ?? null, null, JSON.stringify(expectedKey))
  }
  assert.equal(known.destroyed, false, 'the known device is still let in')
  for (const consent of ['unknown', 'ALLOWED', {}, null, 1]) {
    assert.equal(await ws.engine.dispatch({ cmd: 'peer.consent', pinId: pin.id, expectedKey: KEY_A, consent }) ?? null, null)
  }

  const before = known.writes.length
  const good = { cmd: 'file.send', pinId: pin.id, filename: '../up/notes.txt', mimeType: 'text/plain', dataBase64: 'aGVsbG8=' }
  for (const bad of [{ dataBase64: 'not base64!' }, { dataBase64: '' }, { dataBase64: { $: 1 } }, { dataBase64: 'aGVsbG8=\n{"type":"message"}' }, { mimeType: 'text/html; x' }, { mimeType: 7 }, { mimeType: 'a\r\nb/c' }]) {
    await ws.engine.dispatch({ ...good, ...bad })
  }
  assert.equal(known.writes.length, before, 'nothing of those was written')
  assert.equal(events(ws, 'file.sent').length, 0)
  await ws.engine.dispatch(good)
  const frame = JSON.parse(known.writes.at(-1).toString())
  assert.deepEqual([frame.type, frame.filename, frame.mimeType, frame.data], ['file', 'notes.txt', 'text/plain', 'aGVsbG8='])
  assert.deepEqual({ ...events(ws, 'file.sent')[0].data, timestamp: 0 }, { type: 'file', filename: 'notes.txt', mimeType: 'text/plain', isMine: true, timestamp: 0 })
})

console.log(`\nAPI lifecycle integration: ${passed} passed, ${failed} failed`)
fs.rmSync(trustHome, { recursive: true, force: true })
process.exit(failed > 0 ? 1 : 0)
