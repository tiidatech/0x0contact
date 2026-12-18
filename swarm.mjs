// A stand-in for Hyperswarm over public Nostr relays (experiment). Noise runs end to end inside, with
// the same per-channel keys, so device pinning, receipts and the PIN proof work unchanged.
//
// Outside Noise every event is encrypted with a key made from the topic: a relay sees a random
// sender, the address hash it is for, the size and the time. Events can be lost, doubled (we use
// several relays) or come out of order, so frames are numbered, acknowledged and sent again.
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import { Duplex } from 'streamx'
import NoiseSecretStream from '@hyperswarm/secret-stream'
import { Relay, event } from './nostr.mjs'

// A new connection to a relay can take 20 s behind a proxy (Muse), so the other side may need that long.
const CHUNK = 24 * 1024, GATHER_MS = 40, RESEND_MS = 4_000, DEAD_MS = 60_000, QUIET_MS = 60_000, WINDOW = 16
const DIAL_MS = [0, 4_000, 8_000, 15_000, 30_000, 60_000]
const h = (topic, what) => crypto.createHash('sha256').update(`0x0-public-relay-v1:${what}:`).update(topic).digest()
export const stats = { sent: 0, bytes: 0, resent: 0 }

function seal (key, o, data = Buffer.alloc(0)) {
  const head = Buffer.from(JSON.stringify(o)), n = crypto.randomBytes(12), c = crypto.createCipheriv('chacha20-poly1305', key, n, { authTagLength: 16 })
  const len = Buffer.alloc(2); len.writeUInt16BE(head.length)
  return Buffer.concat([n, c.update(Buffer.concat([len, head, data])), c.final(), c.getAuthTag()]).toString('base64')
}
function unseal (key, text) {
  try {
    const b = Buffer.from(text, 'base64'), d = crypto.createDecipheriv('chacha20-poly1305', key, b.subarray(0, 12), { authTagLength: 16 })
    d.setAuthTag(b.subarray(-16)); const p = Buffer.concat([d.update(b.subarray(12, -16)), d.final()]), l = p.readUInt16BE(0)
    return { ...JSON.parse(p.subarray(2, 2 + l)), data: p.subarray(2 + l) }
  } catch { return null }
}

// A byte stream over frames: `emit(frame, data)` sends one, receive() takes one.
class Pipe {
  constructor (emit) {
    this.emit = emit; this.next = 0; this.seen = 0; this.early = new Map(); this.unacked = new Map(); this.queue = []; this.heard = Date.now(); this.said = Date.now()
    this.stream = new Duplex({ write: (d, cb) => { this.gather ??= []; this.gather.push(d); this.waiting = cb; clearTimeout(this.g); this.g = setTimeout(() => this.cut(), GATHER_MS); cb(null) }, final: cb => { this.cut(); this.put({ end: 1 }); cb(null) }, destroy: cb => { clearInterval(this.t); clearTimeout(this.g); this.emit({ bye: 1 }); cb(null) } })
    this.stream.on('error', () => {})
    this.t = setInterval(() => this.tick(), 1_000)
  }
  cut () { if (!this.gather) return; const all = Buffer.concat(this.gather); this.gather = null; for (let i = 0; i < all.length; i += CHUNK) this.put({}, all.subarray(i, i + CHUNK)) }
  put (o, data) { this.queue.push([o, data]); this.pump() }
  pump () { while (this.queue.length && this.unacked.size < WINDOW) { const [o, data] = this.queue.shift(), f = { ...o, n: this.next++ }; this.unacked.set(f.n, { f, data, at: Date.now(), first: Date.now() }); this.send(f, data) } }
  send (f, data) { this.said = Date.now(); clearTimeout(this.ackT); this.ackT = null; this.emit({ ...f, a: this.seen }, data) }
  // A relay is back: what was sent while it was away was lost there.
  again () { for (const u of this.unacked.values()) u.at = 0 }

  tick () {
    const now = Date.now()
    // Gone: something waits for an answer since DEAD_MS, and nothing came back meanwhile. (Not "nothing
    // heard for DEAD_MS": after a quiet minute that would end a line that is fine.)
    const oldest = this.unacked.values().next().value
    if (oldest && now - oldest.first > DEAD_MS && this.heard < oldest.first) return this.stream.destroy()
    for (const u of this.unacked.values()) if (now - u.at > RESEND_MS) { u.at = now; stats.resent++; this.send(u.f, u.data) }
    if (now - this.said > QUIET_MS) this.put({ ping: 1 }) // also finds out that the other side is gone
  }
  receive (f) {
    this.heard = Date.now()
    if (f.bye) return this.stream.destroy()
    for (const n of this.unacked.keys()) if (n < f.a) this.unacked.delete(n)
    this.pump()
    if (f.n === undefined) return
    if (f.n >= this.seen && f.n < this.seen + 64) this.early.set(f.n, f)
    for (let g; (g = this.early.get(this.seen)); this.seen++) { this.early.delete(this.seen); if (g.data.length) this.stream.push(Buffer.from(g.data)); if (g.end) this.stream.push(null) }
    this.ackT ??= setTimeout(() => { this.ackT = null; this.said = Date.now(); this.emit({ a: this.seen }) }, 300)
  }
}

export class PublicSwarm extends EventEmitter {
  constructor ({ seed, relays, prepare = (c, r) => r() }) {
    super()
    this.keyPair = NoiseSecretStream.keyPair(seed); this.urls = relays; this.prepare = prepare; this.conns = new Set(); this.closers = new Set(); this.destroyed = false
    this.dht = { stats: { requests: { responses: 0 } } }
    // One connection per relay for everything: a new one can take long behind a proxy.
    this.relays = relays.map(host => new Relay('wss://' + host))
    for (const r of this.relays) r.on('ready', () => { this.dht.stats.requests.responses++; for (const p of this.pipes) p.again() })
    this.pipes = new Set()
  }
  // Listens on `inbox` at every relay; send() puts one event on all of them.
  _line (inbox, key, onframe) {
    const ids = new Set(), all = this.relays
    const onevent = e => { if (ids.has(e.id)) return; ids.add(e.id); if (ids.size > 5000) ids.clear(); const f = unseal(key, e.content); if (f) onframe(f) }
    const line = {
      ready: Promise.any(all.map(r => r.listen(inbox, onevent))),
      send: (to, f, data) => { const e = event(to, seal(key, f, data)); for (const r of all) if (r.send(e)) { stats.sent++; stats.bytes += e.content.length } },
      close: () => { for (const r of all) r.forget(inbox); this.closers.delete(line.close) }
    }
    this.closers.add(line.close)
    return line
  }
  _take (initiator, pipe) {
    this.pipes.add(pipe)
    pipe.stream.once('close', () => this.pipes.delete(pipe))
    const noise = new NoiseSecretStream(initiator, pipe.stream, { keyPair: this.keyPair })
    noise.on('error', () => {}); this.conns.add(noise); noise.on('close', () => { this.conns.delete(noise); pipe.stream.destroy() })
    const late = setTimeout(() => noise.destroy(), DEAD_MS)
    noise.opened.then(ok => { clearTimeout(late); if (ok && !this.destroyed) this.prepare(noise, () => this.emit('connection', noise, { ban () {} })) })
    return noise
  }
  join (topic, { server = true, client = true } = {}) {
    const key = h(topic, 'frames'), host = h(topic, 'host').toString('hex'); let ready = Promise.resolve(), wake = () => {}, stop = () => {}
    if (server) {
      const guests = new Map() // inbox of the guest -> Pipe
      const line = this._line(host, key, f => {
        if (!/^[0-9a-f]{64}$/.test(f.from)) return
        let p = guests.get(f.from)
        if (!p) { if (f.n !== 0 || guests.size >= 32) return; p = new Pipe((o, d) => line.send(f.from, o, d)); guests.set(f.from, p); this._take(false, p).on('close', () => setTimeout(() => guests.delete(f.from), 5_000)) }
        p.receive(f)
      })
      ready = line.ready
    } else if (client) {
      let i = 0, timer = null, live = null, stopped = false
      const dial = async () => {
        if (stopped || live || this.destroyed) return
        const inbox = crypto.randomBytes(32).toString('hex'), line = this._line(inbox, key, f => pipe.receive(f)), pipe = new Pipe((o, d) => line.send(host, { ...o, from: inbox }, d))
        live = pipe; await line.ready
        let opened = false; const noise = this._take(true, pipe); noise.opened.then(ok => { opened = ok; if (ok) i = 0 })
        const wait = DIAL_MS[Math.min(++i, DIAL_MS.length - 1)]
        const giveUp = setTimeout(() => { if (!opened) noise.destroy() }, Math.max(wait, 10_000))
        noise.on('close', () => { clearTimeout(giveUp); live = null; setTimeout(line.close, 500); clearTimeout(timer); timer = setTimeout(dial, wait) })
      }
      dial(); wake = () => { if (!live) { clearTimeout(timer); dial() } }; stop = () => { stopped = true; clearTimeout(timer) }
    }
    return { flushed: () => ready.then(() => true), refresh: async () => wake(), destroy: async () => stop() }
  }
  async destroy () { if (this.destroyed) return; this.destroyed = true; for (const c of [...this.conns]) c.destroy(); await new Promise(r => setTimeout(r, 300)); for (const c of [...this.closers]) c(); for (const r of this.relays) r.close() }
}
