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

test('destroying the client does not schedule a reconnect', () => {
  const page = sessionPage(memoryStorage(), '#session=token')
  page.client.destroy()
  assert.equal(page.timers.length, 0)
})

function ui() {
  const handlers = new Map()
  const sends = []
  const save = { addEventListener(event, handler) { this[event] = handler } }
  const elements = new Map([['app', { innerHTML: '' }], ['btn-save-pin', save]])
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
  vm.runInContext(`${mainCode}\nglobalThis.testState = state`, context)
  return { state: context.testState, handlers, sends, save }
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

test('lobby sent events update the matching peer message', () => {
  const page = ui()
  page.state.messages['pin:abcdef0123456789'] = [{ localId: 'sent-id', status: 'queued' }]
  page.state.messages.pin = [{ localId: 'sent-id', status: 'queued' }]
  page.handlers.get('message.sent')({ pinId: 'pin', pubKeyHex: 'abcdef0123456789'.repeat(4), localId: 'sent-id', data: {} })
  assert.equal(page.state.messages['pin:abcdef0123456789'][0].status, 'delivered')
  assert.equal(page.state.messages.pin[0].status, 'queued')
})
