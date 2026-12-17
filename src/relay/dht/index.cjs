// 0x0's fork of @hyperswarm/dht-relay 0.4.3 (ISC, see LICENSE). What differs and why: README.md.
const { Protocol, VERSION } = require('./protocol.cjs')
const { Node } = require('./node.cjs')
const { NodeProxy } = require('./node-proxy.cjs')

module.exports = Node

// The relay's side: serve one client that arrives on `stream`.
module.exports.relay = function relay (dht, stream, limits) {
  const protocol = new Protocol(stream)

  return new Promise((resolve, reject) => {
    protocol._stream.once('close', () => reject(new Error('Closed before the handshake')))
    protocol
      .once('handshake', ({ version }) => {
        if (version !== VERSION) return protocol._stream.destroy(new Error('Unknown version'))
        resolve(new NodeProxy(dht, protocol, limits))
      })
      .alive()
      .heartbeat()
  })
}
