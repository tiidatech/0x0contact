const { HandshakeProxy } = require('./handshake-proxy.cjs')
const crypto = require('crypto')

const { SigneeProxy } = require('./signee-proxy.cjs')
const { verifyAnnounce } = require('./signee.cjs')
const { StreamProxy } = require('./stream-proxy.cjs')

const { hash } = require('./crypto.cjs')
const { nextId } = require('./id.cjs')

// dht -> public key -> the ServerProxy that listens with it
const listeners = new WeakMap()

class ServerProxy {
  constructor (node, protocol, alias, publicKey) {
    this._node = node
    this._protocol = protocol
    this._alias = alias // the client's own name for this server
    this._keyPair = { publicKey, secretKey: null }
    this._closing = null

    this._signee = new SigneeProxy(node, protocol, alias)

    this._server = node._dht.createServer({
      createHandshake: createHandshake.bind(this),
      createSecretStream: createSecretStream.bind(this)
    })

    this._server
      .once('listening', onServerListening.bind(this))
      .on('connection', onServerConnection.bind(this))

    this._listen().catch((err) => {
      // The client cannot be reached. Let it start over, rather than believe that it can.
      if (this._closing === null) this._protocol._stream.destroy(err)
    })
  }

  get publicKey () {
    return this._keyPair.publicKey
  }

  get relayAddresses () {
    return this._server.relayAddresses
  }

  async _listen () {
    const dht = this._node._dht
    const id = this._keyPair.publicKey.toString('hex')

    if (!listeners.has(dht)) listeners.set(dht, new Map())
    const all = listeners.get(dht)

    // A client that lost its connection comes back before we have noticed. hyperdht allows a key once,
    // so the newest takes over, once it has shown that it holds the key: others may use this relay too.
    if (all.has(id)) await this._prove()
    if (this._closing !== null) return
    const before = all.get(id)
    all.set(id, this)
    if (before) {
      before._signee.abandon()
      await before.close()
    }
    if (this._closing !== null) return

    await this._server.listen(this._keyPair, {
      signAnnounce: this._signee._signAnnounce,
      signUnannounce: this._signee._signUnannounce
    })
  }

  async _prove () {
    const { publicKey } = this._keyPair
    const [target, token, peerId] = [hash(publicKey), crypto.randomBytes(32), crypto.randomBytes(32)]
    const signature = await this._signee._signAnnounce(target, token, peerId, { peer: { relayAddresses: [] } })
    if (!verifyAnnounce(signature, publicKey, target, token, peerId)) throw new Error('Not the owner of this key')
  }

  close () {
    if (this._closing === null) this._closing = this._close()
    return this._closing
  }

  async _close () {
    this._node._servers.delete(this._alias)

    try {
      await this._server.close()
    } catch {}

    const all = listeners.get(this._node._dht)
    const id = this._keyPair.publicKey.toString('hex')
    if (all && all.get(id) === this) all.delete(id)

    this._protocol.closed.send({ alias: this._alias })
  }
}

module.exports = {
  ServerProxy
}

function onServerListening () {
  const address = this._server.address()

  this._protocol.listening.send({
    alias: this._alias,
    host: address.host || '0.0.0.0',
    port: address.port || 0
  })
}

function onServerConnection (stream) {
  const { _incoming, _limits } = this._node
  if (this._protocol._stream.destroying || _incoming.size >= _limits.incoming) {
    stream.on('error', () => {})
    return stream.destroy()
  }

  const alias = nextId()

  _incoming.add(stream)
  this._node._opened.add(stream)
  this._node._connecting.set(alias, stream)

  let ended = false
  let failed = null

  stream
    .once('error', (err) => { failed = err })
    .once('end', () => {
      ended = true
      this._protocol.end.send({ alias })
    })
    .once('close', () => {
      _incoming.delete(stream)
      this._node._connecting.delete(alias)
      // Without this the client would keep a connection that no longer exists.
      if (failed || !ended) this._protocol.destroy.send({ paired: true, alias, error: failed && failed.message })
    })

  this._protocol.connection.send({
    alias,
    serverAlias: this._alias,
    handshakeId: stream.handshakeId
  })

  this._node.forward(stream, alias)
}

function createHandshake (keyPair) {
  return new HandshakeProxy(this._node, this._protocol, {
    serverAlias: this._alias,
    isInitiator: false,
    keyPair
  })
}

function createSecretStream (isInitiator, rawStream, options) {
  return new StreamProxy(
    this._protocol,
    null,
    null,
    isInitiator,
    rawStream,
    options
  )
}
