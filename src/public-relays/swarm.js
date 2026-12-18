// A stand-in for Hyperswarm over public Nostr relays (ADR 0016), for places without UDP. Off unless
// ZX0_PUBLIC_RELAYS is set. Noise runs end to end inside, with the channel's usual key, so device
// pinning, receipts and the PIN proof work unchanged.
//
// Outside Noise every event is sealed with a key made from the topic: a relay sees a random sender,
// a hash of the topic as the address, the size and the time. Relays are not trusted: events can be
// lost, doubled, changed, replayed or come out of order, so frames are sealed, numbered, acknowledged
// and sent again, and everything we keep for others has a limit.
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import { Duplex } from 'streamx'
import NoiseSecretStream from '@hyperswarm/secret-stream'
import { useRelay, event } from './nostr.js'

const CHUNK = 24 * 1024 // per event, before sealing
const MAX_CONTENT = 48 * 1024 // a sealed frame of ours is about 33 kB in base64
const GATHER_MS = 40 // small writes in a row go as one event
const RESEND_MS = 4_000
const DEAD_MS = 60_000 // waiting this long for an answer, with nothing heard since: gone
const QUIET_MS = 60_000 // a ping after this long without sending
const WINDOW = 16 // frames on their way
// Frames kept that came before their turn: no more than a sender has on its way (WINDOW), and a
// byte bound, so that someone who knows the PIN cannot fill memory.
const AHEAD = WINDOW
const AHEAD_BYTES = 512 * 1024
const FIRST_MAX = 1_024 // a first frame is about 300 characters
const FIRSTS_PER_S = 100 // first frames tried per channel and second, so junk costs little
const LIVED_MS = 30_000 // a connection that lasted this long counts as a success for the dial backoff
const MAX_QUEUE = 64 // frames waiting to go; then writes wait
const MAX_GUESTS = 16 // per channel: connections being made or open
const OPEN_LIMIT_MS = 60_000 // for the Noise handshake, once both are listening
const GUEST_OPEN_MS = 20_000 // a guest that has not opened by then gives its place to a new one
const GUEST_MIN_MS = 10_000 // a guest this young keeps its place
const MAX_ANSWERS = 4 // per try: the host, and maybe others who know the PIN
const FRESH_MS = 10 * 60_000 // a first frame older than this, or as much ahead, is a replay or a wrong clock
// After a failed try. A new connection to a relay can take 20 s behind a proxy.
const DIAL_MS = [0, 4_000, 8_000, 15_000, 30_000, 60_000]

const h = (topic, what) => crypto.createHash('sha256').update(`0x0-public-relay-v1:${what}:`).update(topic).digest()
const HEX64 = /^[0-9a-f]{64}$/

// `to`: the inbox it is for, so that a relay cannot move it to another inbox of the channel.
export function seal(key, to, head, data = Buffer.alloc(0)) {
  const json = Buffer.from(JSON.stringify(head))
  const nonce = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 })
  cipher.setAAD(Buffer.from(to), { plaintextLength: 2 + json.length + data.length })
  const len = Buffer.alloc(2)
  len.writeUInt16BE(json.length)
  return Buffer.concat([nonce, cipher.update(Buffer.concat([len, json, data])), cipher.final(), cipher.getAuthTag()]).toString('base64')
}

// Cheap checks before any key work: the length and spelling a sealed frame has.
export function plausible(text) {
  return typeof text === 'string' && text.length <= MAX_CONTENT && text.length >= 40 && /^[A-Za-z0-9+/]+={0,2}$/.test(text)
}

// The frame, or null for anything that is not one of ours, whole and unchanged.
export function unseal(key, to, text) {
  if (typeof text !== 'string' || text.length > MAX_CONTENT) return null
  try {
    const b = Buffer.from(text, 'base64')
    if (b.length < 12 + 2 + 16 || b.toString('base64') !== text) return null // one spelling per frame
    const decipher = crypto.createDecipheriv('chacha20-poly1305', key, b.subarray(0, 12), { authTagLength: 16 })
    decipher.setAAD(Buffer.from(to), { plaintextLength: b.length - 28 })
    decipher.setAuthTag(b.subarray(-16))
    const p = Buffer.concat([decipher.update(b.subarray(12, -16)), decipher.final()])
    const len = p.readUInt16BE(0)
    const head = JSON.parse(p.subarray(2, 2 + len))
    if (!head || typeof head !== 'object' || Array.isArray(head)) return null
    return { head, data: p.subarray(2 + len) }
  } catch {
    return null
  }
}

const count = n => Number.isSafeInteger(n) && n >= 0

// A byte stream over frames: `emit(head, data)` sends one, receive() takes one.
export class Pipe {
  constructor(emit) {
    this.emit = emit
    this.next = 0 // our next frame
    this.seen = 0 // frames of theirs before this one have arrived
    this.early = new Map()
    this.earlyBytes = 0
    this.unacked = new Map()
    this.queue = []
    this.heard = Date.now()
    this.said = Date.now()
    this.gather = null
    this.gathered = 0
    this.held = null // a write waiting for room
    this.stream = new Duplex({
      write: (data, cb) => {
        (this.gather ??= []).push(data)
        this.gathered += data.length
        clearTimeout(this.gatherTimer)
        // Enough for a full event: no reason to wait for more.
        if (this.gathered >= CHUNK) this.cut()
        else this.gatherTimer = setTimeout(() => this.cut(), GATHER_MS)
        if (this.queue.length >= MAX_QUEUE) this.held = cb
        else cb(null)
      },
      final: (cb) => { this.cut(); this.put({ end: 1 }); cb(null) },
      destroy: (cb) => { this.stop(); this.emit({ bye: 1 }); cb(null) }
    })
    this.stream.on('error', () => {})
    this.timer = setInterval(() => this.tick(), 1_000)
    this.timer.unref?.()
  }

  stop() {
    clearInterval(this.timer)
    clearTimeout(this.gatherTimer)
    clearTimeout(this.ackTimer)
    const held = this.held
    this.held = null
    held?.(null)
  }

  cut() {
    if (!this.gather) return
    const all = Buffer.concat(this.gather)
    this.gather = null
    this.gathered = 0
    for (let i = 0; i < all.length; i += CHUNK) this.put({}, all.subarray(i, i + CHUNK))
  }

  put(head, data) { this.queue.push([head, data]); this.pump() }

  pump() {
    while (this.queue.length && this.unacked.size < WINDOW) {
      const [head, data] = this.queue.shift()
      const frame = { ...head, n: this.next++ }
      const now = Date.now()
      this.unacked.set(frame.n, { frame, data, at: now, first: now })
      this.send(frame, data)
    }
    if (this.held && this.queue.length < MAX_QUEUE / 2) {
      const held = this.held
      this.held = null
      held(null)
    }
  }

  send(frame, data) {
    this.said = Date.now()
    clearTimeout(this.ackTimer)
    this.ackTimer = null
    this.emit({ ...frame, a: this.seen }, data)
  }

  // A relay is back: what was sent while it was away was lost there. At most every 10 s: a relay
  // that keeps coming back would otherwise have everything sent again each time.
  again() {
    if (Date.now() - (this.lastAgain ?? 0) < 10_000) return
    this.lastAgain = Date.now()
    for (const u of this.unacked.values()) u.at = 0
  }

  tick() {
    const now = Date.now()
    // Gone: something waits for an answer since DEAD_MS, and nothing came back meanwhile. (Not
    // "nothing heard for DEAD_MS": after a quiet minute that would end a line that is fine.)
    const oldest = this.unacked.values().next().value
    if (oldest && now - oldest.first > DEAD_MS && this.heard < oldest.first) return this.stream.destroy()
    for (const u of this.unacked.values()) {
      if (now - u.at > RESEND_MS) { u.at = now; this.send(u.frame, u.data) }
    }
    if (now - this.said > QUIET_MS) this.put({ ping: 1 }) // also finds out that the other side is gone
  }

  receive({ head, data }) {
    if (this.stream.destroying) return
    this.heard = Date.now()
    if (head.bye) return this.stream.destroy()
    if (count(head.a) && head.a <= this.next) for (const n of this.unacked.keys()) if (n < head.a) this.unacked.delete(n)
    this.pump()
    if (head.n === undefined) return
    if (!count(head.n)) return
    if (head.n >= this.seen && head.n < this.seen + AHEAD && !this.early.has(head.n) && this.earlyBytes + data.length <= AHEAD_BYTES) {
      this.early.set(head.n, { head, data })
      this.earlyBytes += data.length
    }
    for (let f; (f = this.early.get(this.seen)); this.seen++) {
      this.early.delete(this.seen)
      this.earlyBytes -= f.data.length
      if (f.data.length) this.stream.push(Buffer.from(f.data))
      if (f.head.end) this.stream.push(null)
    }
    this.ackTimer ??= setTimeout(() => {
      this.ackTimer = null
      this.said = Date.now()
      this.emit({ a: this.seen })
    }, 300)
  }
}

// What came over several relays, each once: by a hash of our own, as relays choose the ids they show.
class Seen {
  constructor() { this.now = new Set(); this.before = new Set() }
  first(content) {
    const id = crypto.createHash('sha256').update(content).digest('base64')
    if (this.now.has(id) || this.before.has(id)) return false
    this.now.add(id)
    if (this.now.size > 4_000) { this.before = this.now; this.now = new Set() }
    return true
  }
}

// Each connection has a key of its own, agreed in its first two frames (X25519): others who know the
// channel (its PIN) can read and send its first frame, but cannot end, change or read the rest of it.
const SPKI = Buffer.from('302a300506032b656e032100', 'hex')
function ephemeral() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519')
  return { pub: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex'), privateKey }
}
function connectionKey(key, mine, theirs, guestPub, hostPub) {
  if (typeof theirs !== 'string' || !HEX64.test(theirs)) return null
  try {
    const shared = crypto.diffieHellman({ privateKey: mine.privateKey, publicKey: crypto.createPublicKey({ key: Buffer.concat([SPKI, Buffer.from(theirs, 'hex')]), format: 'der', type: 'spki' }) })
    return crypto.createHash('sha256').update('0x0-public-relay-v1:connection:').update(key).update(shared).update(guestPub).update(hostPub).digest()
  } catch {
    return null // a point that gives no secret
  }
}
// "<64 hex>.<sealed>": whose connection key it is under (the sender's ephemeral key), and the frame.
function split(content) {
  if (typeof content !== 'string' || content[64] !== '.') return null
  const id = content.slice(0, 64)
  return HEX64.test(id) ? { id, sealed: content.slice(65) } : null
}

export class PublicSwarm extends EventEmitter {
  // relays: URLs from relay-setting.js. prepare(conn, ready): as RelaySwarm's (the PIN proofs).
  // own: the channels are this device's own PINs, which it listens on; otherwise it dials.
  constructor({ seed, relays, prepare = (conn, ready) => ready(), own = false }) {
    super()
    this.keyPair = NoiseSecretStream.keyPair(seed)
    this.prepare = prepare
    this.own = own
    this.conns = new Set()
    this.pipes = new Set()
    this.closers = new Set()
    this.stops = new Set()
    this.wakers = new Set()
    this.destroyed = false
    this.used = relays.map(url => useRelay(url))
    this.relays = this.used.map(u => u.relay)
    // For watchNetwork: a relay that listens counts as an answer. Relays shared with another channel
    // may be listening already: counted a moment later, so that watchNetwork, which starts now,
    // sees them as answers.
    this.dht = { stats: { requests: { responses: 0 } } }
    setImmediate(() => { this.dht.stats.requests.responses += this.relays.filter(r => r.ready).length })
    this.onReady = () => {
      this.dht.stats.requests.responses++
      for (const p of this.pipes) p.again()
    }
    for (const r of this.relays) r.on('ready', this.onReady)
  }

  // Listens on `inbox` at every relay, each event once; send() puts one event on all of them.
  _line(inbox, onevent) {
    const seen = new Seen()
    const heard = (content) => { if (!this.destroyed && seen.first(content)) onevent(content) }
    const listening = this.relays.map(r => r.listen(inbox, heard))
    const line = {
      ready: Promise.any(listening.map(p => p.then(ok => ok || Promise.reject(new Error('full'))))).catch(() => false),
      // Each relay once it listens here, with the relay.
      each: (fn) => listening.forEach((p, i) => p.then(ok => { if (ok) fn(this.relays[i]) })),
      // to: every relay, or only the one given.
      send: (to, content, only = null) => {
        const e = event(to, content)
        for (const r of only ? [only] : this.relays) r.send(e)
      },
      close: () => {
        for (const r of this.relays) r.forget(inbox, heard)
        this.closers.delete(line.close)
      }
    }
    this.closers.add(line.close)
    return line
  }

  _take(initiator, pipe) {
    this.pipes.add(pipe)
    pipe.stream.once('close', () => this.pipes.delete(pipe))
    const noise = new NoiseSecretStream(initiator, pipe.stream, { keyPair: this.keyPair })
    noise.viaPublicRelays = true // for ZX0_DEBUG (peer-gate.js)
    noise.on('error', () => {})
    this.conns.add(noise)
    noise.on('close', () => { this.conns.delete(noise); pipe.stream.destroy() })
    const late = setTimeout(() => noise.destroy(), OPEN_LIMIT_MS)
    late.unref?.()
    noise.opened.then(ok => {
      clearTimeout(late)
      if (ok && !this.destroyed) this.prepare(noise, () => this.emit('connection', noise, { ban() {} }))
    })
    return noise
  }

  // On one of our own PINs we listen; on anyone else's we dial. (Hyperswarm's server and client
  // flags do not say which: chat joins the other side's channel with both.)
  join(topic, { server = true, client = true } = {}) {
    const key = h(topic, 'frames')
    const host = h(topic, 'host').toString('hex')
    let ready = Promise.resolve(true)
    const stops = []
    if (this.own && server) {
      const line = this._listen(host, key)
      ready = line.ready
      stops.push(() => line.close())
    }
    if (!this.own && client) stops.push(this._dial(host, key))
    const session = {
      destroyed: false,
      flushed: () => ready.then(() => true),
      refresh: async () => { for (const wake of this.wakers) wake() },
      destroy: async () => {
        if (session.destroyed) return
        session.destroyed = true
        for (const stop of stops) stop()
        this.stops.delete(session.destroy)
      }
    }
    this.stops.add(session.destroy)
    return session
  }

  // Guests by the key they made for this connection (not by inbox: whoever knows the PIN can send
  // a first frame with another's inbox, which then only makes a guest of its own).
  _listen(host, key) {
    const guests = new Map() // guest's ephemeral key -> { pipe, key, opened, since, hello }
    const recent = new Map() // ephemeral keys that started a guest lately -> when: again is a replay
    const firsts = { second: 0, count: 0 }
    const line = this._line(host, (content) => {
      // A frame of a guest we know, under its own key.
      const known = split(content)
      if (known) {
        const guest = guests.get(known.id)
        const frame = guest && unseal(guest.key, host, known.sealed)
        if (frame) { guest.hello = null; guest.pipe.receive(frame) }
        return
      }
      // A first frame, under the channel's key: says hello with our key for this guest. Its form and
      // how many came this second are checked before any decryption.
      if (!plausible(content) || content.length > FIRST_MAX) return
      const second = Math.floor(Date.now() / 1000)
      if (second !== firsts.second) { firsts.second = second; firsts.count = 0 }
      if (++firsts.count > FIRSTS_PER_S) return
      const frame = unseal(key, host, content)
      if (!frame) return
      const { from, n, t, e } = frame.head
      if (typeof from !== 'string' || !HEX64.test(from) || n !== 0 || typeof e !== 'string' || !HEX64.test(e)) return
      const known2 = guests.get(e)
      if (known2) return known2.hello?.() // the guest has not heard us yet
      if (recent.has(e) || !(Math.abs(Date.now() - t) < FRESH_MS)) return
      const mine = ephemeral()
      const connKey = connectionKey(key, mine, e, e, mine.pub)
      if (!connKey || !this._room(guests)) return
      this._remember(recent, e)
      const send = (head, data) => line.send(from, `${mine.pub}.${seal(connKey, from, head, data)}`)
      const pipe = new Pipe(send)
      const guest = { pipe, key: connKey, opened: false, since: Date.now(), hello: () => send({ hello: 1 }) }
      guests.set(e, guest)
      const noise = this._take(false, pipe)
      noise.opened.then(ok => { guest.opened = ok })
      noise.on('close', () => { if (guests.get(e) === guest) guests.delete(e) })
      guest.hello()
    })
    return line
  }

  _remember(recent, id) {
    const now = Date.now()
    if (recent.size > 1_000) for (const [k, at] of recent) if (now - at > FRESH_MS) recent.delete(k)
    if (recent.size > 2_000) recent.clear()
    recent.set(id, now)
  }

  // A place for a new guest: one that has not opened in time gives its place, else the oldest such
  // that is not too young to have had a chance, else the open one heard from least lately.
  _room(guests) {
    const now = Date.now()
    for (const [id, g] of guests) if (!g.opened && now - g.since > GUEST_OPEN_MS) { g.pipe.stream.destroy(); guests.delete(id) }
    if (guests.size < MAX_GUESTS) return true
    let waiting = [...guests].filter(([, g]) => !g.opened && now - g.since > GUEST_MIN_MS).sort((a, b) => a[1].since - b[1].since)[0]
    // All open: the one heard from least lately makes room (it dials again if it still wants to),
    // so that whoever knows a public PIN cannot hold every place with connections of their own.
    waiting ??= [...guests].filter(([, g]) => now - g.since > GUEST_MIN_MS).sort((a, b) => a[1].pipe.heard - b[1].pipe.heard)[0]
    if (!waiting) return false
    waiting[1].pipe.stream.destroy()
    guests.delete(waiting[0])
    return true
  }

  // Dials until a connection opens, and again when it is lost. Returns the stop.
  //
  // The first frame only says who we are for this try (inbox, ephemeral key). Whoever answers it
  // gets a connection of its own: the host, another program of the same device, or someone else who
  // knows the PIN and answers first. Noise and the PIN proof then decide, as with every peer that
  // answers on the DHT; the commands take one connection.
  _dial(host, key) {
    let tries = 0
    let timer = null
    let live = null
    let stopped = false
    const dial = async () => {
      if (stopped || live || this.destroyed) return
      const inbox = crypto.randomBytes(32).toString('hex')
      const mine = ephemeral()
      const answers = new Map() // host's ephemeral key -> { key, pipe, noise }
      let opened = false
      const attempt = live = { closed: false }
      const line = this._line(inbox, (content) => {
        const reply = split(content)
        if (!reply || !plausible(reply.sealed)) return
        let answer = answers.get(reply.id)
        if (!answer) {
          if (answers.size >= MAX_ANSWERS) return
          const connKey = connectionKey(key, mine, reply.id, mine.pub, reply.id)
          const first = connKey && unseal(connKey, inbox, reply.sealed)
          if (!first) return
          const pipe = new Pipe((head, data) => line.send(host, `${mine.pub}.${seal(connKey, host, head, data)}`))
          answer = { key: connKey, pipe }
          answers.set(reply.id, answer)
          answer.noise = this._take(true, pipe)
          // The backoff starts over only after a connection that lasted: one turned away at once
          // (another device that knows the PIN) must not make us dial every few seconds.
          let openedAt = 0
          answer.noise.opened.then(ok => { if (ok) { opened = true; openedAt = Date.now() } })
          answer.noise.on('close', () => {
            if (openedAt && Date.now() - openedAt >= LIVED_MS) tries = 0
            answers.delete(reply.id)
            if (opened && !answers.size) end()
          })
          if (!first.head.hello) pipe.receive(first)
          return
        }
        const frame = unseal(answer.key, inbox, reply.sealed)
        if (frame && !frame.head.hello) answer.pipe.receive(frame)
      })
      const hello = (only) => line.send(host, seal(key, host, { n: 0, from: inbox, e: mine.pub, t: Date.now() }), only)
      const end = () => {
        if (attempt.closed) return
        attempt.closed = true
        clearInterval(again)
        clearTimeout(giveUp)
        for (const a of answers.values()) a.noise.destroy()
        if (live === attempt) live = null
        setTimeout(line.close, 500).unref?.()
        clearTimeout(timer)
        if (!stopped && !this.destroyed) timer = setTimeout(dial, wait)
      }
      attempt.end = end
      const wait = DIAL_MS[Math.min(++tries, DIAL_MS.length - 1)]
      let again = null
      let giveUp = null
      await line.ready
      if (stopped || this.destroyed) return end()
      const had = new Set(this.relays.filter(r => r.ready))
      hello()
      // The first hello went only to the relays already open; one that drops it (one that limits
      // senders) would cost a whole resend. Each relay that comes later gets it at once.
      line.each(r => { if (!had.has(r) && !opened && !attempt.closed) hello(r) })
      again = setInterval(() => { if (!opened) hello() }, RESEND_MS) // until someone answers
      again.unref?.()
      giveUp = setTimeout(() => { if (!opened) end() }, Math.max(wait, 20_000))
      giveUp.unref?.()
    }
    dial()
    const wake = () => { if (!live) { clearTimeout(timer); dial() } }
    this.wakers.add(wake)
    return () => { stopped = true; clearTimeout(timer); this.wakers.delete(wake); live?.end?.() }
  }

  async destroy() {
    if (this.destroyed) return
    this.destroyed = true
    for (const stop of [...this.stops]) stop()
    for (const conn of [...this.conns]) conn.destroy()
    await new Promise(resolve => setTimeout(resolve, 300)) // for the byes
    for (const close of [...this.closers]) close()
    for (const r of this.relays) r.off('ready', this.onReady)
    for (const u of this.used) u.release()
  }
}
