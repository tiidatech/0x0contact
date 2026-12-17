const { noisePayload } = require('hyperdht/lib/messages')
const { encode, decode } = require('compact-encoding')

const { nextId } = require('./id.cjs')

const TIMEOUT = 15 * 1e3

// Has the client do the Noise handshake. hyperdht was written for one that answers at once, see
// README.md (4).
class HandshakeProxy {
  constructor (node, protocol, { remoteStreamAlias = null, serverAlias = null, isInitiator, keyPair, remotePublicKey = null }) {
    this._node = node
    this._protocol = protocol
    this._id = nextId()
    this._remoteStreamAlias = remoteStreamAlias
    this._serverAlias = serverAlias
    this._isInitiator = isInitiator
    this._keyPair = keyPair
    this._received = false
    this._streamId = 0

    this.remotePublicKey = remotePublicKey // hyperdht hands it to its firewall
    this.firstMessage = null

    this._remoteId = null
    this._holepunchSecret = null
    this._pending = null
  }

  send (payload) {
    if (!this._isInitiator) {
      this._streamId = payload.udx.id
      this._node._guard.hold(this._streamId)
    }
    const sent = this._ask('noiseSend', encode(noisePayload, payload)).then(message => message.payload)
    if (this._isInitiator) this.firstMessage = sent
    return sent
  }

  async recv (payload) {
    // hyperdht asks several nodes and takes the first answer. Here it takes a round trip to read one,
    // so a second can come in meanwhile.
    if (this._received) return null
    this._received = true

    const message = await this._ask('noiseReceive', payload)

    if (message.payload.length === 0) throw new Error('Handshake denied')
    return decode(noisePayload, message.payload)
  }

  final () {
    if (!this._isInitiator) this._node._guard.release(this._streamId)
    return {
      id: this._id,
      isInitiator: this._isInitiator,
      publicKey: this._keyPair.publicKey,
      remoteId: this._remoteId,
      remotePublicKey: this.remotePublicKey,
      holepunchSecret: this._holepunchSecret
    }
  }

  _ask (message, payload) {
    return new Promise((resolve, reject) => {
      if (this._protocol._stream.destroying) return reject(new Error('Client is gone'))
      if (this._pending !== null || this._node._handshakes.size >= this._node._limits.waiting) return reject(new Error('Busy'))

      const done = settle => (value) => {
        clearTimeout(timer)
        this._pending = null
        this._node._handshakes.delete(this._id)
        settle(value)
      }
      const timer = setTimeout(done(reject), TIMEOUT, new Error('No answer'))

      this._pending = { resolve: done(resolve), reject: done(reject) }
      this._node._handshakes.set(this._id, this)

      this._protocol[message].send({
        isInitiator: this._isInitiator,
        id: this._id,
        remoteStreamAlias: this._remoteStreamAlias,
        serverAlias: this._serverAlias,
        payload
      })
    })
  }

  _onNoiseReply (message) {
    if (this._pending === null) return

    if (message.remotePublicKey) this.remotePublicKey = message.remotePublicKey

    if (message.complete) {
      this._remoteId = message.remoteId
      this._holepunchSecret = message.holepunchSecret
    }

    this._pending.resolve(message)
  }
}

module.exports = {
  HandshakeProxy
}
