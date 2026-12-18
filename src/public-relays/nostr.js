// The little of Nostr that 0x0 needs (ADR 0016): signed ephemeral events, kind 21059, which relays
// must not store. Everything that comes from a relay is untrusted: sizes, rates and ids are ours to
// check, and what is inside an event is sealed by swarm.js.
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import { schnorr } from '@noble/curves/secp256k1.js'
import WebSocket from 'ws'
import relayClient from '../relay/client.cjs'

export const KIND = 21059
const MAX_MESSAGE_BYTES = 128 * 1024 // an event of ours is about 33 kB
// Per relay, all inboxes together, before anything is known about them: only a bound on the work a
// flood can cause (junk costs a hash and a failed decryption). Lower, it would let anyone who sees
// an address silence it.
const MAX_EVENTS_PER_S = 2_000
const MAX_INBOXES = 512 // per relay: a REQ each
const PING_MS = 25_000
// Nothing heard (not even a pong) for this long: the connection is dead without saying so, as after
// a machine slept or changed networks. Closed and made again.
const STALE_MS = 70_000
// A relay that says we send too much (OK false, "rate-limited"): nothing goes there for a while,
// longer each time it says so again, so that its limit is not made to last. Others carry it.
const QUIET_MS = [30_000, 60_000, 120_000, 300_000]
const RESUBSCRIBE_MS = 20_000 // a relay that ended one of our subscriptions (CLOSED) is asked again
const OPEN_MS = 45_000 // proxy (30 s) and handshake together

const hex = bytes => Buffer.from(bytes).toString('hex')

// A new key for every event. It hides nothing from the relay, which sees the connection it came
// over; it only keeps others who read these events from telling senders apart by key.
export function event(to, content) {
  const secret = crypto.randomBytes(32)
  const e = { pubkey: hex(schnorr.getPublicKey(secret)), created_at: Math.floor(Date.now() / 1000), kind: KIND, tags: [['p', to]], content }
  e.id = crypto.createHash('sha256').update(JSON.stringify([0, e.pubkey, e.created_at, e.kind, e.tags, e.content])).digest('hex')
  e.sig = hex(schnorr.sign(Buffer.from(e.id, 'hex'), secret))
  return e
}

// wss:// anywhere, ws:// on this machine only (tests).
export function checkUrl(value) {
  let url
  try { url = new URL(value) } catch { return null }
  if (url.username || url.password || url.hash || url.search) return null
  if (url.protocol === 'wss:') return url.href
  if (url.protocol === 'ws:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return url.href
  return null
}

// One connection to a relay, made again when lost, for any number of inboxes: listen(inbox, onevent).
// Emits 'ready' on each new connection and 'down' when it is lost.
export class Relay extends EventEmitter {
  constructor(url) {
    super()
    this.setMaxListeners(0)
    this.url = url
    this.inboxes = new Map() // inbox -> Map(onevent -> heard): several channels may listen on one
    this.ready = false
    this.closed = false
    this.retry = 1_000
    this.lastOpenMs = 0
    this.renewMs = null // when known: how long a connection may live here (some proxies cut them)
    this.ws = null
    this.sockets = new Set()
    this.quietUntil = 0
    this.quietStep = 0
    this._open()
  }

  // The first connection, one after a loss, or (renewing) one that takes over from the current one
  // before that is cut: the old one is closed once the new one listens.
  _open(renewing = false) {
    const agent = relayClient.proxyAgent(new URL(this.url))
    let ws
    try {
      ws = new WebSocket(this.url, { agent, handshakeTimeout: OPEN_MS, maxPayload: MAX_MESSAGE_BYTES, perMessageDeflate: false, followRedirects: false })
    } catch {
      return this._later()
    }
    if (!renewing) this.ws = ws
    this.sockets.add(ws)
    const started = Date.now()
    let opened = 0
    let renew = null
    let second = 0
    let count = 0
    const late = setTimeout(() => ws.terminate(), OPEN_MS + 5_000)
    late.unref?.()
    ws.heard = Date.now()
    const beat = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return
      if (Date.now() - ws.heard > STALE_MS) return ws.terminate()
      ws.ping()
    }, PING_MS)
    ws.on('pong', () => { ws.heard = Date.now() })
    beat.unref?.()
    ws.on('error', () => {})
    ws.on('unexpected-response', () => ws.terminate())
    ws.on('open', () => {
      clearTimeout(late)
      if (this.closed) return ws.terminate()
      opened = Date.now()
      ws.heard = opened
      this.lastOpenMs = opened - started
      const old = this.ws
      this.ws = ws
      for (const inbox of this.inboxes.keys()) this._ask(inbox)
      if (renewing && old && old !== ws) { old.retired = true; setTimeout(() => old.close(), 3_000).unref?.() }
      this.ready = true
      this.emit('ready')
      // Take over before this one is cut, with time to open the next.
      if (this.renewMs) renew = setTimeout(() => { if (!this.closed && this.ws === ws) this._open(true) }, Math.max(5_000, this.renewMs - this.lastOpenMs - 5_000))
    })
    ws.on('message', (data, binary) => {
      ws.heard = Date.now()
      if (binary || ws !== this.ws) return
      const now = Math.floor(Date.now() / 1000)
      if (now !== second) { second = now; count = 0 }
      if (++count > MAX_EVENTS_PER_S) return
      let m
      try { m = JSON.parse(data) } catch { return }
      if (!Array.isArray(m) || typeof m[1] !== 'string') return
      if (m[0] === 'OK') return this._answered(m[2] === true, m[3])
      const listeners = this.inboxes.get(m[1])
      if (!listeners) return
      if (m[0] === 'EVENT' && m[2] && typeof m[2].content === 'string') for (const onevent of [...listeners.keys()]) onevent(m[2].content)
      else if (m[0] === 'EOSE') { listeners.passing = true; for (const heard of [...listeners.values()]) heard() }
      else if (m[0] === 'CLOSED') this._askLater(m[1])
    })
    ws.on('close', () => {
      this.sockets.delete(ws)
      clearTimeout(late)
      agent?.giveUp()
      clearInterval(beat)
      clearTimeout(renew)
      if (this.closed || ws.retired || ws !== this.ws) return
      const lived = opened ? Date.now() - opened : 0
      // Cut after a while without our doing: probably a limit, so it will happen again.
      if (lived >= 30_000) this.renewMs = Math.min(this.renewMs ?? Infinity, lived)
      // Waits longer each time, unless it had worked for a while: a relay that closes at once does
      // not make us come back every second.
      if (lived >= 30_000) this.retry = 1_000
      if (this.ready) { this.ready = false; this.emit('down') }
      this._later()
    })
  }

  _later() {
    if (this.closed) return
    setTimeout(() => { if (!this.closed) this._open() }, this.retry * (0.5 + Math.random())).unref?.()
    this.retry = Math.min(this.retry * 2, 60_000)
  }

  _send(message) {
    if (this.ws?.readyState !== WebSocket.OPEN) return false
    this.ws.send(JSON.stringify(message), () => {})
    return true
  }

  // Resolves once the relay passes on what comes for this inbox (or false if it takes no more).
  listen(inbox, onevent) {
    let listeners = this.inboxes.get(inbox)
    if (!listeners) {
      if (this.inboxes.size >= MAX_INBOXES) return Promise.resolve(false)
      this.inboxes.set(inbox, listeners = new Map())
      if (this.ready) this._ask(inbox)
    }
    return new Promise(resolve => {
      listeners.set(onevent, () => resolve(true))
      if (listeners.passing) resolve(true) // someone here asked for it before
    })
  }

  _ask(inbox) { this._send(['REQ', inbox, { kinds: [KIND], '#p': [inbox], since: Math.floor(Date.now() / 1000) - 5 }]) }

  // The relay stops passing it on when nobody here listens any more.
  forget(inbox, onevent) {
    const listeners = this.inboxes.get(inbox)
    if (!listeners?.delete(onevent) || listeners.size) return
    this.inboxes.delete(inbox)
    this._send(['CLOSE', inbox])
  }

  _answered(ok, reason) {
    if (ok) { this.quietStep = 0; return }
    if (!/rate.?limit|slow down|too (many|fast)/i.test(String(reason ?? ''))) return
    if (Date.now() < this.quietUntil) return
    this.quietUntil = Date.now() + QUIET_MS[Math.min(this.quietStep++, QUIET_MS.length - 1)]
  }

  _askLater(inbox) {
    const listeners = this.inboxes.get(inbox)
    if (!listeners || listeners.again) return
    listeners.again = setTimeout(() => {
      listeners.again = null
      if (this.inboxes.get(inbox) === listeners && this.ready) this._ask(inbox)
    }, RESUBSCRIBE_MS)
    listeners.again.unref?.()
  }

  send(e) {
    if (Date.now() < this.quietUntil) return false
    return this._send(['EVENT', e])
  }
  close() {
    this.closed = true
    for (const ws of this.sockets) ws.terminate()
  }
}

// One Relay per URL in this process, shared by every channel: a new connection can take 20 s behind
// a proxy, and relays limit connections. Closed when the last user lets go.
const pool = new Map() // url -> { relay, users }
export function useRelay(url) {
  let entry = pool.get(url)
  if (!entry) pool.set(url, entry = { relay: new Relay(url), users: 0 })
  entry.users++
  let done = false
  return {
    relay: entry.relay,
    release() {
      if (done) return
      done = true
      if (--entry.users > 0) return
      pool.delete(url)
      entry.relay.close()
    }
  }
}
