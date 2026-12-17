const EventEmitter = require('events')
const SecretStream = require('@hyperswarm/secret-stream')

const { Signee } = require('./signee.cjs')
const { Stream } = require('./stream.cjs')

const crypto = require('./crypto.cjs')
const { nextId } = require('./id.cjs')

class Server extends EventEmitter {
  constructor (node, protocol, alias, options = {}) {
    super()

    this._node = node
    this._protocol = protocol
    this._alias = alias

    this._firewall = options.firewall || allowAll

    this._keyPair = null
    this._address = null
    this._listening = null
    this._closing = null
    this._closed = false

    this._onStreamClose = onStreamClose.bind(this)

    this._protocol._stream
      .once('close', this._onStreamClose)

    this._onClosed = onClosed.bind(this)
    this._onListening = onListening.bind(this)
    this._onConnection = onConnection.bind(this)

    this.ready = async function ready () {
      await this._protocol.ready()
    }
  }

  get closed () {
    return this._closing !== null
  }

  get publicKey () {
    return this._keyPair && this._keyPair.publicKey
  }

  listen (keyPair = this._node.defaultKeyPair) {
    if (this._listening) return this._listening

    this._keyPair = keyPair

    this._node._signees.set(
      this._alias,
      new Signee(this._protocol, crypto.hash(keyPair.publicKey), keyPair)
    )

    this._protocol.listen.send({
      alias: this._alias,
      publicKey: keyPair.publicKey
    })

    this._listening = new Promise((resolve) => {
      this.once('listening', () => resolve())
      this.once('close', () => resolve())
    })

    return this._listening
  }

  address () {
    return this._address
  }

  async close () {
    if (this._closing) return this._closing

    if (this._closed) return
    if (this._listening) await this._listening
    else {
      this._closing = Promise.resolve()
      return this._closing
    }

    if (this._closed) return

    this._protocol.close.send({ alias: this._alias })

    this._closing = new Promise((resolve) => {
      this.once('close', () => resolve())
    })

    return this._closing
  }
}

module.exports = {
  Server
}

function onStreamClose () {
  if (!this._closed) this._onClosed()
}

function onClosed () {
  this._closed = true
  this._closing = Promise.resolve()

  this.emit('close')
}

function onListening (message) {
  this._address = {
    publicKey: this.publicKey,
    host: message.host,
    port: message.port
  }

  this.emit('listening')
}

function onConnection (message) {
  const handshake = this._node._handshakes.get(message.handshakeId)

  // The peer's key is the one the Noise handshake proved. The relay has no say in it, and it cannot
  // pass a handshake made with one of our servers off as one made with another.
  if (!handshake || !handshake.complete || handshake.owner !== this) return
  this._node._forget(message.handshakeId)

  const remoteAlias = message.alias
  const alias = nextId()

  const stream = new Stream(
    this._node,
    this._protocol,
    alias,
    remoteAlias,
    false,
    {
      publicKey: this.publicKey
    },
    handshake.remotePublicKey
  )

  stream.handshakeHash = handshake.hash

  this._node._connections.set(remoteAlias, stream)

  stream
    .once('close', () => this._node._connections.delete(remoteAlias))

  this._protocol.connected.send({ alias, remoteAlias })

  stream.noiseStream = new SecretStream(false, stream, {
    publicKey: stream.publicKey,
    remotePublicKey: stream.remotePublicKey,
    handshake: {
      publicKey: stream.publicKey,
      remotePublicKey: stream.remotePublicKey,
      hash: handshake.hash,
      tx: handshake.tx,
      rx: handshake.rx
    }
  })

  this.emit('connection', stream.noiseStream)
}

function allowAll () {
  return false
}
