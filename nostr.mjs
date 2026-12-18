// The little of Nostr that is needed: signed ephemeral events (kind 21059: relays must not store them).
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import { schnorr } from '@noble/curves/secp256k1.js'
import WebSocket from 'ws'
import proxy from './proxy.cjs'

const { proxyAgent } = proxy

const hex = bytes => Buffer.from(bytes).toString('hex')
export const KIND = 21059

// A new key for every event, as gift wraps do: a relay cannot tell that two come from one sender.
export function event (to, content) {
  const secret = crypto.randomBytes(32)
  const e = { pubkey: hex(schnorr.getPublicKey(secret)), created_at: Math.floor(Date.now() / 1000), kind: KIND, tags: [['p', to]], content }
  e.id = crypto.createHash('sha256').update(JSON.stringify([0, e.pubkey, e.created_at, e.kind, e.tags, e.content])).digest('hex')
  e.sig = hex(schnorr.sign(Buffer.from(e.id, 'hex'), secret))
  return e
}

// One connection to a relay, made again when lost, for any number of inboxes: listen(inbox, onevent).
// Emits 'ready', 'ok' / 'no' for what was sent, and 'problem'.
export class Relay extends EventEmitter {
  constructor (url) {
    super()
    this.url = url
    this.inboxes = new Map() // inbox -> { onevent, ready }
    this.openMs = null
    this.from = Date.now()
    this.ready = false
    this.drops = 0
    this.retry = 1000
    this.lastOpenMs = 0
    this.renewMs = null // when known: how long a connection may live here (some proxies cut them)
    this._open()
  }

  // Opens a connection. The first one, one after a loss, or (renewing) one that takes over from the
  // current one before that is cut: then the old one is closed once the new one listens.
  _open (renewing = false) {
    const agent = proxyAgent(new URL(this.url))
    const ws = new WebSocket(this.url, { agent, handshakeTimeout: 10_000, maxPayload: 1 << 20 })
    if (!renewing) this.ws = ws
    const started = Date.now()
    let opened = 0
    let renew = null
    const beat = setInterval(() => { if (ws.readyState === 1) ws.ping() }, 25_000)
    ws.on('error', err => { if (ws === this.ws) this.emit('problem', err.message) })
    ws.on('unexpected-response', (_, res) => { if (ws === this.ws) this.emit('problem', `HTTP ${res.statusCode}`); ws.terminate() })
    ws.on('open', () => {
      if (this.closed) return ws.terminate()
      opened = Date.now()
      this.lastOpenMs = opened - started
      this.retry = 1000
      this.openMs ??= opened - this.from
      const old = this.ws
      this.ws = ws
      for (const inbox of this.inboxes.keys()) this._ask(inbox)
      if (renewing && old !== ws) { old.retired = true; setTimeout(() => old.close(), 3_000) }
      this.ready = true
      if (!renewing) this.emit('ready')
      // Take over before this one is cut, with time to open the next.
      if (this.renewMs) renew = setTimeout(() => { if (!this.closed && this.ws === ws) this._open(true) }, Math.max(5_000, this.renewMs - this.lastOpenMs - 5_000))
    })
    ws.on('message', data => {
      let m
      try { m = JSON.parse(data) } catch { return }
      if (m[0] === 'EVENT') this.inboxes.get(m[1])?.onevent(m[2])
      else if (m[0] === 'EOSE') this.inboxes.get(m[1])?.ready()
      else if (m[0] === 'OK') this.emit(m[2] ? 'ok' : 'no', m[1], m[3])
      else if (m[0] === 'CLOSED' || m[0] === 'NOTICE') this.emit('notice', m.slice(1).join(' '))
    })
    ws.on('close', () => {
      agent?.giveUp()
      clearInterval(beat)
      clearTimeout(renew)
      if (this.closed || ws.retired || ws !== this.ws) return
      // Cut after a while without our doing: probably a limit, so it will happen again.
      if (opened && Date.now() - opened > 20_000) this.renewMs = Math.min(this.renewMs ?? Infinity, Date.now() - opened)
      this.ready = false
      this.emit('down')
      this.drops++
      setTimeout(() => { if (!this.closed) this._open() }, this.retry)
      this.retry = Math.min(this.retry * 2, 60_000)
    })
  }

  // Resolves once the relay passes on what comes for this inbox.
  listen (inbox, onevent) {
    const heard = new Promise(resolve => this.inboxes.set(inbox, { onevent, ready: () => resolve(true) }))
    if (this.ready) this._ask(inbox)
    return heard
  }

  _ask (inbox) { this.ws.send(JSON.stringify(['REQ', inbox, { kinds: [KIND], '#p': [inbox], since: Math.floor(Date.now() / 1000) - 5 }])) }
  forget (inbox) { if (this.inboxes.delete(inbox) && this.ready) this.ws.send(JSON.stringify(['CLOSE', inbox])) }
  send (e) { if (this.ws.readyState !== 1) return false; this.ws.send(JSON.stringify(['EVENT', e])); return true }
  close () { this.closed = true; this.ws.terminate() }
}
