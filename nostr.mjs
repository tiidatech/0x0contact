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

// One relay, connected again when lost. Emits 'event' for what is sent to `to`, and 'ok' / 'no'.
export class Relay extends EventEmitter {
  constructor (url, to) {
    super()
    this.url = url
    this.to = to
    this.ready = false
    this.drops = 0
    this.retry = 1000
    this._open()
  }

  _open () {
    const ws = this.ws = new WebSocket(this.url, { agent: proxyAgent(new URL(this.url)), handshakeTimeout: 10_000, maxPayload: 1 << 20 })
    const beat = setInterval(() => { if (ws.readyState === 1) ws.ping() }, 25_000)
    ws.on('error', err => this.emit('problem', err.message))
    ws.on('unexpected-response', (_, res) => { this.emit('problem', `HTTP ${res.statusCode}`); ws.terminate() })
    ws.on('open', () => {
      this.retry = 1000
      if (!this.to) return this._ready()
      ws.send(JSON.stringify(['REQ', 's', { kinds: [KIND], '#p': [this.to], since: Math.floor(Date.now() / 1000) - 5 }]))
    })
    ws.on('message', data => {
      let m
      try { m = JSON.parse(data) } catch { return }
      if (m[0] === 'EVENT') this.emit('event', m[2])
      else if (m[0] === 'EOSE') this._ready()
      else if (m[0] === 'OK') this.emit(m[2] ? 'ok' : 'no', m[1], m[3])
      else if (m[0] === 'CLOSED' || m[0] === 'NOTICE') this.emit('notice', m.slice(1).join(' '))
    })
    ws.on('close', () => {
      clearInterval(beat)
      this.ready = false
      if (this.closed) return
      this.drops++
      setTimeout(() => { if (!this.closed) this._open() }, this.retry)
      this.retry = Math.min(this.retry * 2, 60_000)
    })
  }

  _ready () { this.ready = true; this.emit('ready') }
  send (e) { if (this.ws.readyState !== 1) return false; this.ws.send(JSON.stringify(['EVENT', e])); return true }
  close () { this.closed = true; this.ws.terminate() }
}
