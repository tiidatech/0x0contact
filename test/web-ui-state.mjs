import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import * as uri from '../src/core/uri.js'

function compile(file) {
  return ts.transpileModule(fs.readFileSync(new URL(file, import.meta.url), 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS }
  }).outputText
}

const wsCode = compile('../web-ui/src/ws.ts')
const mainCode = compile('../web-ui/src/main.ts')

function sessionPage(storage, fragment = '') {
  const sockets = []
  const timers = []
  const location = { hash: fragment, pathname: '/', search: '', protocol: 'http:', host: 'localhost:3000' }
  class Socket {
    static OPEN = 1
    readyState = 1
    constructor(url, protocols) { this.protocols = protocols; sockets.push(this) }
    close() { this.onclose?.() }
  }
  const context = vm.createContext({
    exports: {}, URLSearchParams, location, sessionStorage: storage,
    history: { replaceState() { location.hash = '' } },
    WebSocket: Socket, console: { error() {} },
    setTimeout(callback) { timers.push(callback); return timers.length }, clearTimeout() {}
  })
  vm.runInContext(wsCode, context)
  context.exports.ws.connect()
  return { sockets, timers, location, client: context.exports.ws }
}

function memoryStorage() {
  const values = new Map()
  return { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) }
}

test('same-tab reload restores the session after removing the fragment', () => {
  const storage = memoryStorage()
  const first = sessionPage(storage, '#session=first-token')
  assert.equal(first.location.hash, '')
  const reloaded = sessionPage(storage)
  assert.equal(reloaded.sockets.length, 1)
  assert.equal(reloaded.sockets[0].protocols[1], '0x0-session.first-token')
  const replaced = sessionPage(storage, '#session=new-token')
  assert.equal(replaced.sockets[0].protocols[1], '0x0-session.new-token')
  assert.equal(sessionPage(storage).sockets[0].protocols[1], '0x0-session.new-token')
})

test('storage failures retain a fragment session and missing sessions stay closed', () => {
  const unavailable = { getItem() { throw Error('unavailable') }, setItem() { throw Error('unavailable') } }
  assert.equal(sessionPage(unavailable, '#session=token').sockets.length, 1)
  assert.equal(sessionPage(unavailable).sockets.length, 0)
})

test('a stopped server or a link that no longer opens it: no endless reconnecting, and the page says so', () => {
  const stopped = sessionPage(memoryStorage(), '#session=token')
  let told = 0
  stopped.client.on('connection.stopped', () => { told++ })
  stopped.sockets[0].onclose({ code: 4000 })
  assert.equal(stopped.timers.length, 0)
  assert.equal(told, 1)

  const gone = sessionPage(memoryStorage(), '#session=token')
  gone.client.on('connection.stopped', () => { told++ })
  for (let i = 0; i < 10 && gone.timers.length === i; i++) {
    gone.sockets.at(-1).onclose({ code: 1006 })
    if (gone.timers.length > i) gone.timers[i]()
  }
  assert.equal(gone.timers.length, 4, 'four retries, then it stops')
  assert.equal(told, 2)

  // A connection that opened starts the count over.
  const blip = sessionPage(memoryStorage(), '#session=token')
  for (let i = 0; i < 8; i++) {
    blip.sockets.at(-1).onopen()
    blip.sockets.at(-1).onclose({ code: 1006 })
    blip.timers.at(-1)()
  }
  assert.equal(blip.sockets.length, 9)
})

test('destroying the client does not schedule a reconnect', () => {
  const page = sessionPage(memoryStorage(), '#session=token')
  page.client.destroy()
  assert.equal(page.timers.length, 0)
})

function ui(extra = {}) {
  const handlers = new Map()
  const sends = []
  const button = () => ({ addEventListener(event, handler) { this[event] = handler } })
  const save = button()
  const connect = button()
  const elements = new Map([['app', { innerHTML: '' }], ['btn-save-pin', save], ['btn-do-connect', connect], ...Object.entries(extra)])
  const context = vm.createContext({
    exports: {}, crypto, console,
    require(name) {
      if (name === '../../src/core/uri.js') return uri
      assert.equal(name, './ws.js')
      return { ws: {
        on: (event, handler) => handlers.set(event, handler), connect() {},
        send: (cmd, payload) => sends.push({ cmd, payload })
      } }
    },
    document: {
      getElementById: id => elements.get(id) ?? null,
      querySelectorAll: () => [], documentElement: { classList: { add() {}, toggle() {} } }
    },
    setTimeout() {}, setInterval() {}, clearInterval() {}
  })
  vm.runInContext(`${mainCode}\nglobalThis.testState = state\nglobalThis.testPinAddress = pinAddress`, context)
  return { state: context.testState, pinAddress: context.testPinAddress, handlers, sends, save, connect }
}

test('saving a PIN submits the exact value shown in the form', () => {
  const page = ui()
  page.state.newPinValue = 'a1b2c3'
  page.save.click()
  assert.equal(page.sends[0].cmd, 'pin.create')
  assert.equal(page.sends[0].payload.value, 'a1b2c3')
})

test('removing an active PIN leaves its lobby and closes the PIN view', () => {
  const page = ui()
  page.state.activePin = { id: 'expired' }
  page.state.activeLobbyKey = 'peer'
  page.state.screen = 'requestChat'
  page.handlers.get('inbox.list')({ data: [] })
  assert.equal(page.state.activePin, null)
  assert.equal(page.state.activeLobbyKey, null)
  assert.equal(page.state.screen, 'welcome')
})

test('number renewal clears PIN state while preserving contact conversations', () => {
  const page = ui()
  page.state.inbox = [{ id: 'old-pin' }]
  page.state.activePin = { id: 'old-pin' }
  page.state.activeLobbyKey = 'peer'
  page.state.messages = { 'old-pin': [] }
  page.state.lobbyThreads = { 'old-pin': [] }
  page.state.peerStatus = { 'old-pin': 'connected', 'contact-id': 'connected' }
  page.state.contactMessages = { 'contact-id': [] }
  page.handlers.get('number.renewed')({ data: { number: 'new-number' } })
  assert.equal(page.state.number, 'new-number')
  assert.equal(page.state.inbox.length, 0)
  assert.equal(page.state.activePin, null)
  assert.equal(page.state.activeLobbyKey, null)
  assert.equal(Object.keys(page.state.messages).length, 0)
  assert.equal(Object.keys(page.state.lobbyThreads).length, 0)
  assert.equal(page.state.peerStatus['old-pin'], undefined)
  assert.equal(page.state.peerStatus['contact-id'], 'connected')
  assert.ok(page.state.contactMessages['contact-id'])
})

test('another device: banner with its exact key to trust or keep out; writing still queues', () => {
  const app = { innerHTML: '' }
  const buttons = Object.fromEntries(['btn-consent-allow', 'btn-consent-deny'].map(id => [id, { dataset: { key: 'ab'.repeat(32) }, addEventListener(_, fn) { this.click = () => fn({ currentTarget: this }) } }]))
  const page = ui({ app, ...buttons })
  page.state.activePin = { id: 'pin', value: 'c0ffee', label: 'ann' }
  page.state.screen = 'chat'
  page.handlers.get('peer.status')({ pinId: 'pin', status: 'changed', peer: { key: 'ab'.repeat(32), consent: 'unknown', keyChanged: true } })
  assert.match(app.innerHTML, /device changed/)
  assert.match(app.innerHTML, new RegExp(`data-key="${'ab'.repeat(32)}">// trust new device<`))
  assert.match(app.innerHTML, />\/\/ keep out</)
  assert.match(app.innerHTML, /placeholder="message\.\.\."/)
  buttons['btn-consent-allow'].click()
  assert.deepEqual({ ...page.sends.at(-1).payload }, { pinId: 'pin', contactId: undefined, expectedKey: 'ab'.repeat(32), consent: 'allowed' })
  page.handlers.get('peer.status')({ pinId: 'pin', status: 'disconnected' })
  assert.doesNotMatch(app.innerHTML, /trust new device/)
})

test('lobby sent events update the matching peer message', () => {
  const page = ui()
  page.state.messages['pin:abcdef0123456789'] = [{ localId: 'sent-id', status: 'queued' }]
  page.state.messages.pin = [{ localId: 'sent-id', status: 'queued' }]
  page.handlers.get('message.sent')({ pinId: 'pin', pubKeyHex: 'abcdef0123456789'.repeat(4), localId: 'sent-id', data: {} })
  assert.equal(page.state.messages['pin:abcdef0123456789'][0].status, 'delivered')
  assert.equal(page.state.messages.pin[0].status, 'queued')
})

test('the connect field accepts a pasted address link or the legacy form', () => {
  for (const pasted of ['https://0x0.contact/a#0x0-293-4471-0038/c0ffee', ' 0x0://0x0-293-4471-0038/c0ffee ']) {
    const page = ui({ 'connect-number': { value: pasted }, 'connect-pin': { value: '' }, 'connect-label': { value: 'alex' } })
    page.connect.click()
    assert.equal(page.sends[0].cmd, 'chat.start')
    assert.equal(page.sends[0].payload.theirNumber, '0x0-293-4471-0038')
    assert.equal(page.sends[0].payload.theirPin, 'c0ffee')
    assert.equal(page.sends[0].payload.label, 'alex')
  }
})

test('copy buttons share the address link', () => {
  const page = ui()
  page.state.number = '0x0-293-4471-0038'
  assert.equal(page.pinAddress({ value: 'c0ffee' }), 'https://0x0.contact/a#0x0-293-4471-0038/c0ffee')
})

// Values made in the page's own context, compared as plain data.
const plain = value => JSON.parse(JSON.stringify(value))

function chatInput(value) {
  return { value, style: {}, addEventListener(event, handler) { this[event] = handler } }
}

test('a contact message shows as waiting at once, and is marked delivered by its id', () => {
  const send = { addEventListener(event, handler) { this[event] = handler } }
  const page = ui({ 'btn-send': send, 'chat-input': chatInput('hello') })
  page.state.activeContact = { id: 'c1', theirNumber: '0x0-111-2222-3333', theirPin: 'abcdef' }
  page.state.screen = 'chat'
  page.handlers.get('contacts.list')({ data: [page.state.activeContact] })
  send.click()
  const sent = page.sends.at(-1)
  assert.equal(sent.cmd, 'contact.message.send')
  assert.ok(sent.payload.localId)
  assert.deepEqual(plain(page.state.contactMessages.c1.map(m => [m.content, m.status])), [['hello', 'queued']])
  page.handlers.get('message.queued')({ contactId: 'c1', localId: sent.payload.localId, data: { content: 'hello', isMine: true, timestamp: 1 } })
  assert.equal(page.state.contactMessages.c1.length, 1, 'not twice in the tab that sent it')
  page.handlers.get('contact.message.sent')({ contactId: 'c1', localId: sent.payload.localId, data: { content: 'hello', isMine: true, timestamp: 1 } })
  assert.deepEqual(plain(page.state.contactMessages.c1.map(m => [m.content, m.status])), [['hello', 'delivered']])
})

test('what another tab sent shows here too', () => {
  const page = ui()
  page.handlers.get('message.queued')({ pinId: 'p1', localId: 'x1', data: { content: 'from the other tab', isMine: true, timestamp: 1 } })
  page.handlers.get('message.queued')({ pinId: 'p1', shortKey: 'abcdef0123456789', localId: 'x2', data: { content: 'reply', isMine: true, timestamp: 2 } })
  assert.deepEqual(plain(page.state.messages.p1.map(m => [m.content, m.status])), [['from the other tab', 'queued']])
  assert.equal(page.state.messages['p1:abcdef0123456789'][0].content, 'reply')
  page.handlers.get('message.sent')({ pinId: 'p1', pubKeyHex: 'abcdef0123456789'.repeat(4), localId: 'x3', data: { content: 'sent there', isMine: true, timestamp: 3 } })
  assert.equal(page.state.messages['p1:abcdef0123456789'].at(-1).content, 'sent there')
})

test('a message longer than is sent stays in the box with a note', () => {
  const send = { addEventListener(event, handler) { this[event] = handler } }
  const note = { textContent: '' }
  const input = chatInput('x'.repeat(65537))
  const page = ui({ 'btn-send': send, 'chat-input': input, 'input-note': note })
  page.state.activePin = { id: 'p1', value: 'c0ffee' }
  page.state.screen = 'chat'
  page.handlers.get('inbox.list')({ data: [page.state.activePin] })
  send.click()
  assert.equal(page.sends.filter(s => s.cmd === 'message.send').length, 0)
  assert.equal(input.value.length, 65537)
  assert.match(note.textContent, /too long/)
})

test('a requester on a public PIN can be kept out', () => {
  const key = 'ab'.repeat(32)
  const app = { innerHTML: '' }
  const deny = { dataset: { key }, addEventListener(_, fn) { this.click = () => fn({ currentTarget: this }) } }
  const page = ui({ app, 'btn-request-deny': deny })
  page.state.activePin = { id: 'lobby', value: 'c0ffee', type: 'lobby' }
  page.state.activeLobbyKey = key
  page.state.screen = 'requestChat'
  page.state.lobbyThreads.lobby = [{ pubKeyHex: key, shortKey: key.slice(0, 16), latest: null, count: 1 }]
  page.handlers.get('inbox.list')({ data: [page.state.activePin] })
  assert.match(app.innerHTML, />\/\/ deny</)
  deny.click()
  assert.deepEqual({ ...page.sends.at(-1).payload }, { pinId: 'lobby', pubKeyHex: key, expectedKey: key, consent: 'denied' })
  assert.equal(page.state.screen, 'requests')
  assert.equal(page.state.lobbyThreads.lobby.length, 0)
})

test('a page opened later: one thread per requester with the full key, its history asked for, deny shown', () => {
  const key = 'cd'.repeat(32)
  const short = key.slice(0, 16)
  const app = { innerHTML: '' }
  const page = ui({ app })
  const pin = { id: 'lobby', value: 'c0ffee', type: 'lobby' }
  // The sidebar asks for the requesters of a public PIN without it being opened.
  page.handlers.get('init')({ data: { number: '0x0-123-4567-8901', inbox: [pin], contacts: [], prefs: {} } })
  assert.deepEqual({ ...page.sends.find(s => s.cmd === 'lobby.list').payload }, { pinId: 'lobby' })
  page.handlers.get('lobby.threads')({ pinId: 'lobby', data: [{ pubKeyHex: short, latest: null, count: 1 }] })
  assert.match(app.innerHTML, /1 sender</)
  // The same requester connecting is the same thread, now with its full key.
  page.handlers.get('lobby.connected')({ pinId: 'lobby', pubKeyHex: key })
  assert.equal(page.state.lobbyThreads.lobby.length, 1)
  assert.equal(page.state.lobbyThreads.lobby[0].pubKeyHex, key)
  page.handlers.get('lobby.message')({ pinId: 'lobby', pubKeyHex: key, shortKey: short, data: { content: 'again', isMine: false, timestamp: 1 } })
  assert.equal(page.state.lobbyThreads.lobby.length, 1)

  // A thread opened by its name gets its history and the full key from the server.
  page.state.activePin = pin
  page.state.activeLobbyKey = short
  page.state.screen = 'requestChat'
  page.handlers.get('lobby.thread.messages')({ pinId: 'lobby', shortKey: short, pubKeyHex: key, data: [
    { content: 'hello?', isMine: false, timestamp: 1 }, { content: 'queued reply', isMine: true, timestamp: 2, localId: 'q1', status: 'queued' }
  ] })
  assert.equal(page.state.activeLobbyKey, key)
  assert.match(app.innerHTML, /hello\?/)
  assert.match(app.innerHTML, /queued reply/)
  assert.match(app.innerHTML, />\/\/ deny</)
})

test('a custom PIN lifetime is kept within 52 weeks', () => {
  const field = value => ({ value, addEventListener() {} })
  const page = ui({ 'expiry-custom-num': field('999'), 'expiry-custom-unit': field('w') })
  page.state.newPinExpiry = 'custom'
  page.save.click()
  assert.equal(page.sends.at(-1).payload.expiry, '52w')
  const hours = ui({ 'expiry-custom-num': field('9000'), 'expiry-custom-unit': field('h') })
  hours.state.newPinExpiry = 'custom'
  hours.save.click()
  assert.equal(hours.sends.at(-1).payload.expiry, '8736h')
})

test('the page says when it is closed for good', () => {
  const app = { innerHTML: '' }
  const page = ui({ app })
  page.handlers.get('connection.stopped')({})
  assert.match(app.innerHTML, /open the link that c0x0 web prints/)
})

// A link with a one-time code (the one the browser is opened with, or one for another device):
// traded for the session before the first connection.
function codePage(storage, fragment, answer) {
  const sockets = []
  const requests = []
  const location = { hash: fragment, pathname: '/', search: '', protocol: 'http:', host: '127.0.0.1:3000' }
  class Socket {
    static OPEN = 1
    readyState = 1
    constructor(url, protocols) { this.protocols = protocols; sockets.push(this) }
    close() { this.onclose?.() }
  }
  const context = vm.createContext({
    exports: {}, URLSearchParams, location, sessionStorage: storage, JSON, Promise,
    history: { replaceState() { location.hash = '' } },
    WebSocket: Socket, console: { error() {} },
    fetch: async (url, options) => { requests.push({ url, options }); return answer() },
    setTimeout() { return 1 }, clearTimeout() {}
  })
  vm.runInContext(wsCode, context)
  let stopped = 0
  context.exports.ws.on('connection.stopped', () => { stopped++ })
  context.exports.ws.connect()
  return { sockets, requests, location, stopped: () => stopped }
}
const settle = () => new Promise(resolve => setImmediate(resolve))

test('a link with a code: the code is traded once for the session, and is gone from the address bar', async () => {
  const storage = memoryStorage()
  const page = codePage(storage, '#code=one-time', () => ({ ok: true, json: async () => ({ token: 'the-session' }) }))
  assert.equal(page.location.hash, '', 'out of the address bar before anything else')
  assert.equal(page.sockets.length, 0, 'no connection before the code is traded')
  await settle()
  assert.equal(page.requests.length, 1)
  assert.equal(page.requests[0].url, '/session')
  assert.equal(page.requests[0].options.method, 'POST')
  assert.deepEqual(JSON.parse(page.requests[0].options.body), { code: 'one-time' })
  assert.equal(page.sockets.length, 1)
  assert.equal(page.sockets[0].protocols[1], '0x0-session.the-session')
  assert.equal(storage.getItem('0x0.web.session'), 'the-session')
  // A reload of that tab has no code any more and uses what it kept.
  const reloaded = codePage(storage, '', () => { throw new Error('nothing to trade') })
  assert.equal(reloaded.requests.length, 0)
  assert.equal(reloaded.sockets[0].protocols[1], '0x0-session.the-session')
})

test('a code that no longer works: the tab keeps what it had, or says it is closed', async () => {
  const storage = memoryStorage()
  storage.setItem('0x0.web.session', 'earlier')
  const kept = codePage(storage, '#code=used', () => ({ ok: false, json: async () => ({}) }))
  await settle()
  assert.equal(kept.sockets[0].protocols[1], '0x0-session.earlier')
  const fresh = codePage(memoryStorage(), '#code=used', () => ({ ok: false, json: async () => ({}) }))
  await settle()
  assert.equal(fresh.sockets.length, 0)
  assert.equal(fresh.stopped(), 1)
  // Whatever the answer holds, only text is taken as a session.
  const odd = codePage(memoryStorage(), '#code=x', () => ({ ok: true, json: async () => ({ token: { $: 1 } }) }))
  await settle()
  assert.equal(odd.sockets.length, 0)
})

test('a file someone sent: listed by its name, and never breaks the page', () => {
  const app = { innerHTML: '' }
  const page = ui({ app })
  const file = { id: 'f1', from: 'peer', type: 'file', filename: 'photo.png', mimeType: 'image/png', isMine: false, timestamp: 5 }
  const pin = { id: 'p1', value: 'c0ffee', label: 'ann', unread: 1, latest: file }
  const contact = { id: 'c1', theirNumber: '0x0-111-2222-3333', theirPin: 'abcdef', label: '', unread: 1, latest: { ...file, filename: undefined } }
  // The newest record of a chat is a file (no text): the lists still render.
  page.handlers.get('init')({ data: { number: '0x0-123-4567-8901', inbox: [pin, { id: 'lob', value: 'facade', type: 'lobby' }], contacts: [contact], prefs: {} } })
  assert.match(app.innerHTML, /\/\/ file {2}photo\.png/)
  assert.match(app.innerHTML, /\/\/ file {2}file/)
  // In the chat, and as it arrives (its body is not part of the event, and would not be kept).
  page.state.activePin = pin
  page.state.screen = 'chat'
  page.handlers.get('messages.list')({ pinId: 'p1', data: [file, { content: 'hi', isMine: false, timestamp: 6 }] })
  assert.match(app.innerHTML, /msg-bubble">\/\/ file {2}photo\.png</)
  page.handlers.get('file.received')({ pinId: 'p1', data: { type: 'file', filename: '<img src=x onerror=alert(1)>.png', mimeType: 'image/png', dataBase64: 'AAAA', isMine: false, timestamp: 7 } })
  assert.match(app.innerHTML, /\/\/ file {2}&lt;img src=x onerror=alert\(1\)&gt;\.png/)
  assert.doesNotMatch(app.innerHTML, /<img/)
  assert.equal(page.state.messages.p1.at(-1).dataBase64, undefined)
  assert.equal(page.state.inbox[0].latest.filename, '<img src=x onerror=alert(1)>.png')
  // On a public PIN, in the requester's own thread.
  const key = 'ef'.repeat(32)
  page.handlers.get('lobby.file')({ pinId: 'lob', pubKeyHex: key, shortKey: key.slice(0, 16), data: { type: 'file', filename: 'cv.pdf', isMine: false, timestamp: 8 } })
  assert.equal(page.state.messages[`lob:${key.slice(0, 16)}`][0].filename, 'cv.pdf')
  assert.equal(page.state.lobbyThreads.lob[0].latest.filename, 'cv.pdf')
  // Records of any shape (an older version, a damaged line) are shown as nothing rather than thrown on.
  page.handlers.get('messages.list')({ pinId: 'p1', data: [{ isMine: false, timestamp: 1 }, { content: 7, isMine: false, timestamp: 2 }, { content: null, filename: 9, type: 'file', isMine: false, timestamp: 3 }] })
  page.handlers.get('inbox.list')({ data: [{ ...pin, latest: { content: { a: 1 }, timestamp: 1, isMine: false } }] })
  page.handlers.get('message.received')({ pinId: 'p1', data: null })
  assert.match(app.innerHTML, /class="msg theirs"/)
})

test('setting up an agent: this version, with a number and a folder of its own', () => {
  const app = { innerHTML: '' }
  const page = ui({ app })
  const pin = { id: 'p1', value: 'c0ffee', label: 'ann', unread: 0, latest: null }
  page.handlers.get('init')({ data: { number: '0x0-123-4567-8901', version: '1.9.7', inbox: [pin], contacts: [], prefs: {} } })
  page.state.activePin = pin
  page.state.screen = 'agentExport'
  page.handlers.get('inbox.list')({ data: [pin] })
  assert.match(app.innerHTML, /npx -y @0x0contact\/c0x0@1\.9\.7 mcp --safe --home ~\/\.0x0-agents\/agent/)
  assert.match(app.innerHTML, /claude mcp add 0x0 -- npx -y @0x0contact\/c0x0@1\.9\.7 mcp --safe --home/)
  assert.doesNotMatch(app.innerHTML, /@latest/)
  assert.doesNotMatch(app.innerHTML, /c0x0@[\d.]+ mcp(?! --safe --home)/, 'never the form that opens this number to the agent')
  assert.match(app.innerHTML, /cannot see your PINs or read your chats/)
  // A version that is not one is not put into a command people copy.
  const odd = ui({ app })
  odd.handlers.get('init')({ data: { number: '0x0-123-4567-8901', version: '1.0.0; rm -rf ~', inbox: [pin], contacts: [], prefs: {} } })
  odd.state.activePin = pin
  odd.state.screen = 'agentExport'
  odd.handlers.get('inbox.list')({ data: [pin] })
  assert.doesNotMatch(app.innerHTML, /rm -rf/)
  assert.match(app.innerHTML, /npx -y @0x0contact\/c0x0 mcp --safe --home/)
})
