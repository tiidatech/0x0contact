const { nextId } = require('./id.cjs')

const TIMEOUT = 15 * 1e3

// Has the client sign: its secret key never comes here.
class SigneeProxy {
  constructor (node, protocol, signee) {
    this._waiting = new Set()
    this._abandoned = false

    const ask = message => (target, token, peerId, { peer }) => new Promise((resolve, reject) => {
      if (this._abandoned || protocol._stream.destroying) return reject(new Error('Client is gone'))

      const id = nextId()
      const done = settle => (value) => {
        clearTimeout(timer)
        node._signatures.delete(id)
        this._waiting.delete(fail)
        settle(value)
      }
      const fail = done(reject)
      const timer = setTimeout(fail, TIMEOUT, new Error('No signature'))

      this._waiting.add(fail)

      node._signatures.set(id, { resolve: done(resolve), reject: fail })

      protocol[message].send({
        id,
        signee,
        token,
        peerId,
        relayAddresses: peer.relayAddresses
      })
    })

    this._signAnnounce = ask('signAnnounce')
    this._signUnannounce = ask('signUnannounce')
  }

  // Stop asking: the client is not there any more, or another took its place.
  abandon () {
    this._abandoned = true
    for (const fail of [...this._waiting]) fail(new Error('Abandoned'))
  }
}

module.exports = {
  SigneeProxy
}
