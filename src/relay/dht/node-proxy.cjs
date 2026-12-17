const { encode } = require('compact-encoding')

const { HandshakeProxy } = require('./handshake-proxy.cjs')
const { ServerProxy } = require('./server-proxy.cjs')
const { SigneeProxy } = require('./signee-proxy.cjs')
const { StreamProxy } = require('./stream-proxy.cjs')

const { announcers } = require('./codecs.cjs')
const { guard, isPublic } = require('./guard.cjs')
const { nextId } = require('./id.cjs')

// What one session may hold at a time. 0x0 opens one session per PIN or contact, and needs a few of each.
const LIMITS = {
  servers: 4,
  queries: 8,
  connections: 32, // that the client made; more are refused
  connectsPerMinute: 120,
  incoming: 128, // that peers made. Anyone who knows the topic can, so more are turned away and cost the client nothing
  waiting: 64, // handshakes the client has to answer; peers over it are turned away
  requestsPerMinute: 120, // each makes the relay ask many nodes of the network
  address: isPublic, // where a client may send the relay to
  buffered: 1024 * 1024, // bytes a client's peers have not taken yet: the client has to wait
  bufferedMost: 8 * 1024 * 1024, // should that not be enough
  stallMs: 5_000, // a peer that takes nothing for so long while the client waits is given up
  waitMs: 60_000, // the longest a client waits at a stretch; then the peer that has the most left is given up
  pause: () => {}, // stops (true) or goes on (false) reading from the client
  pool: { used: 0, max: 128 * 1024 * 1024 }, // and those of all clients of this relay
  received: () => 0 // told how many bytes came from a peer; answers for how many ms to stop reading from it
}

// One client's session on the relay. A client that goes over a limit loses the session.
class NodeProxy {
  constructor (dht, protocol, limits) {
    this._limits = { ...LIMITS, ...limits }
    this._requests = { since: 0, count: 0 }
    this._connects = { since: 0, count: 0 }
    this._buffered = 0
    this._incoming = new Set()
    this._opened = new WeakSet() // streams that can take bytes
    this._relief = null
    this._guard = guard(dht, this._limits.address)
    this._dht = dht
    this._protocol = protocol

    this._servers = new Map() // client's alias -> ServerProxy
    this._queries = new Map() // client's id -> query
    this._connecting = new Map() // our alias -> stream of a peer that called, until the client took it
    this._connections = new Map() // client's alias -> stream
    this._handshakes = new Map() // our id -> HandshakeProxy that waits for the client
    this._signatures = new Map() // our id -> { resolve, reject }

    waitForFirstMessage(dht)

    this._protocol._stream.once('close', () => this._onClose())

    const handlers = { connect, connected, listen, destroy, end, data, lookup, announce, unannounce, close, signature, noiseReply }
    for (const name in handlers) this._protocol.on(name, handlers[name].bind(this))
  }

  _onClose () {
    // Whoever waits for the client waits in vain. Left pending, its key could never listen again.
    for (const handshake of [...this._handshakes.values()]) handshake._pending.reject(new Error('Client is gone'))
    for (const signature of [...this._signatures.values()]) signature.reject(new Error('Client is gone'))
    for (const query of [...this._queries.values()]) query.destroy()
    for (const stream of [...this._connecting.values()]) stream.destroy()
    for (const stream of [...this._connections.values()]) stream.destroy()
    for (const stream of [...this._incoming]) stream.destroy()
    clearInterval(this._relief)
    this._limits.pool.used -= this._buffered
    this._buffered = 0
    for (const server of [...this._servers.values()]) server.close()
  }

  // Called before the relay does work for the client.
  _request (held, max) {
    if (overRate(this._requests, this._limits.requestsPerMinute)) throw new Error('Too many requests')
    if (held.size >= max) throw new Error('Too many at a time')
  }

  // What peers have not taken yet, in this session and in all.
  measure () {
    let sum = 0
    for (const stream of this._connections.values()) sum += stream._writableState.buffered
    this._limits.pool.used += sum - this._buffered
    this._buffered = sum
  }

  // Lets the client wait until its peers have taken what they were sent.
  relieve () {
    if (this._relief !== null) return
    this._limits.pause(true)
    const seen = new Map() // stream -> { left, at }
    const since = Date.now()
    let alive = since
    this._relief = setInterval(() => {
      this.measure()
      const now = Date.now()
      // Its heartbeat waits behind its data, because we do not read. That is not its fault.
      if (now - alive > 1_000) {
        alive = now
        this._protocol.alive()
      }
      if (now - since > this._limits.waitMs) {
        const left = stream => stream._writableState.buffered
        const most = [...this._connections.values()].reduce((a, b) => left(a) >= left(b) ? a : b)
        most.destroy(new Error('The peer is too slow'))
        this._connections.forEach((stream, alias) => { if (stream === most) this._connections.delete(alias) })
        this.measure()
      }
      for (const stream of this._connections.values()) {
        const left = stream._writableState.buffered
        const last = seen.get(stream)
        if (!last || left < last.left || left === 0) seen.set(stream, { left, at: now })
        else if (now - last.at > this._limits.stallMs) stream.destroy(new Error('The peer is too slow'))
      }
      if (this._buffered > this._limits.buffered / 2) return
      clearInterval(this._relief)
      this._relief = null
      this._limits.pause(false)
    }, 10)
  }

  // Passes on what a peer sends, only as fast as it may come in.
  forward (stream, alias) {
    stream.on('data', (data) => {
      this._protocol.data.send({ alias, data: [data] })
      const wait = this._limits.received(data.byteLength)
      if (wait <= 0) return
      stream.pause()
      setTimeout(() => { if (!stream.destroying) stream.resume() }, wait)
    })
  }

  _query (id, start) {
    if (this._queries.has(id)) throw new Error('Query id used twice')
    this._request(this._queries, this._limits.queries)
    const query = start()
    this._queries.set(id, query)

    query
      .once('error', () => {})
      .on('data', (data) => {
        this._protocol.result.send({ id, data: encode(announcers, data) })
      })
      .once('close', () => {
        this._queries.delete(id)
        this._protocol.finished.send({ id })
      })
  }
}

module.exports = {
  NodeProxy
}

function overRate (counter, max) {
  const now = Date.now()
  if (now - counter.since > 60 * 1e3) Object.assign(counter, { since: now, count: 0 })
  return ++counter.count > max
}

function connect ({ alias: remoteAlias, publicKey, remotePublicKey, relayAddresses }) {
  if (this._connections.has(remoteAlias)) throw new Error('Alias used twice')

  const alias = nextId()

  // Peers can make a client connect a lot, by announcing themselves. That must not end its session.
  if (this._connections.size >= this._limits.connections + this._incoming.size || overRate(this._connects, this._limits.connectsPerMinute)) {
    return this._protocol.destroy.send({ paired: false, alias, remoteAlias, error: 'Busy' })
  }

  let handshake = null

  // dht.connect() makes its session and its handshake before it returns. Keep them together for
  // waitForFirstMessage().
  const { session } = this._dht
  let own = null
  this._dht.session = (...args) => { own = session.apply(this._dht, args); return own }

  let stream
  try {
    stream = this._dht.connect(remotePublicKey, {
      keyPair: { publicKey, secretKey: null },
      relayAddresses: relayAddresses.filter(this._limits.address), // where the peer was last reachable; without them it has to be searched for
      createHandshake: (keyPair, remotePublicKey) => {
        handshake = new HandshakeProxy(this, this._protocol, {
          remoteStreamAlias: remoteAlias,
          isInitiator: true,
          keyPair,
          remotePublicKey
        })
        return handshake
      },
      createSecretStream: (isInitiator, rawStream, options) => new StreamProxy(
        this._protocol,
        alias,
        remoteAlias,
        isInitiator,
        rawStream,
        options
      )
    })
  } finally {
    delete this._dht.session
  }
  if (own) handshakes.set(own, handshake)

  this._connections.set(remoteAlias, stream)

  let paired = false
  let ended = false
  let failed = null

  stream
    .once('error', (err) => { failed = err })
    .once('open', () => {
      paired = true
      this._opened.add(stream)
      this._protocol.open.send({ alias, remoteAlias, handshakeId: stream.handshakeId })
    })
    .once('end', () => {
      ended = true
      this._protocol.end.send({ alias })
    })
    .once('close', () => {
      this._connections.delete(remoteAlias)
      if (failed || !ended) this._protocol.destroy.send({ paired, alias, remoteAlias, error: failed && failed.message })
    })

  this.forward(stream, alias)
}

function connected ({ alias, remoteAlias }) {
  const stream = this._connecting.get(remoteAlias)
  if (!stream) return
  if (this._connections.has(alias)) throw new Error('Alias used twice')

  this._connecting.delete(remoteAlias)
  this._connections.set(alias, stream)
  stream.once('close', () => this._connections.delete(alias))
}

function listen ({ alias, publicKey }) {
  if (this._servers.has(alias)) throw new Error('Alias used twice')
  this._request(this._servers, this._limits.servers)

  this._servers.set(alias, new ServerProxy(this, this._protocol, alias, publicKey))
}

function close ({ alias }) {
  const server = this._servers.get(alias)
  if (server) server.close()
}

function destroy ({ alias, error }) {
  const stream = this._connections.get(alias)
  if (stream) stream.destroy(error ? new Error(error) : null)
}

function end ({ alias }) {
  const stream = this._connections.get(alias)
  if (stream) stream.end()
}

function data ({ alias, data }) {
  const stream = this._connections.get(alias)
  if (!stream) return
  for (const chunk of data) stream.write(chunk)
  this.measure()
  const { buffered, bufferedMost, pool } = this._limits
  // A client of ours writes only once a stream is open.
  const early = !this._opened.has(stream) && stream._writableState.buffered > buffered / 4
  if (early || this._buffered > bufferedMost || pool.used > pool.max) stream.destroy(new Error('The peer is too slow'))
  else if (this._buffered > buffered) this.relieve()
}

function lookup ({ id, topic }) {
  this._query(id, () => this._dht.lookup(topic))
}

function announce ({ id, topic, publicKey }) {
  const signee = new SigneeProxy(this, this._protocol, id)

  // Say where the client's server can be reached, as Hyperswarm does without a relay. Otherwise every
  // peer has to search for it first, which takes seconds on the public DHT.
  const server = [...this._servers.values()].find(server => server.publicKey.equals(publicKey))
  const relayAddresses = server ? server.relayAddresses : []

  this._query(id, () => this._dht.announce(topic, { publicKey, secretKey: null }, relayAddresses, {
    signAnnounce: signee._signAnnounce,
    signUnannounce: signee._signUnannounce
  }))
}

function unannounce ({ id, topic, publicKey }) {
  const signee = new SigneeProxy(this, this._protocol, id)

  this._query(id, () => this._dht.lookupAndUnannounce(topic, { publicKey, secretKey: null }, {
    signAnnounce: signee._signAnnounce,
    signUnannounce: signee._signUnannounce
  }))
}

function signature ({ id, signature }) {
  const waiting = this._signatures.get(id)
  if (waiting) waiting.resolve(signature)
}

function noiseReply (message) {
  const handshake = this._handshakes.get(message.id)
  if (handshake) handshake._onNoiseReply(message)
}

// hyperdht tries two nodes at once, and the second relies on the first message being made at once.
// Ours takes a round trip, so the second would go out empty. Make it wait.
const handshakes = new WeakMap() // dht session -> HandshakeProxy
const patched = new WeakSet()

function waitForFirstMessage (dht) {
  if (patched.has(dht)) return
  patched.add(dht)

  const ask = dht._router.peerHandshake.bind(dht._router)
  dht._router.peerHandshake = async (target, options, to) => {
    if (options.noise) return ask(target, options, to)
    const handshake = options.session && handshakes.get(options.session)
    return ask(target, { ...options, noise: handshake ? await handshake.firstMessage : null }, to)
  }
}
