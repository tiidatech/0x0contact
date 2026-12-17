// Two things hyperdht does not need for itself, but a relay does. Both wrap the relay's own node.
//
// 1. Where a stream may go. Its address can come from a client, from the client's peer or from any
//    node of the DHT, so it could point into the relay's own network. A private address is used only
//    if it has shown that it wants this: it answered a DHT ping, or sent the first packet itself.
// 2. A peer's first packet can arrive while the client still makes the handshake. hyperdht's server
//    takes the handshake to be done by then and would throw. Keep the packet's address until it is.
const MAX_SEEN = 1000

const guards = new WeakMap()

class Guard {
  constructor (dht, isAllowed) {
    this._isAllowed = isAllowed
    this._seen = new Set()
    this._streams = new Map() // stream id -> { hold, early, firewall }

    const ping = dht.ping.bind(dht)
    dht.ping = async (to, ...rest) => {
      const answer = await ping(to, ...rest)
      this._see(to)
      return answer
    }

    const create = dht.createRawStream.bind(dht)
    dht.createRawStream = (options = {}) => {
      const entry = { hold: false, early: null, deliver: null }
      const stream = create(!options.firewall
        ? options
        : {
            ...options,
            firewall: (socket, port, host) => {
              if (entry.hold) {
                if (entry.early === null) entry.early = [socket, port, host]
                return false
              }
              this._see({ host, port })
              return options.firewall(socket, port, host)
            }
          })

      entry.deliver = () => {
        const { early } = entry
        if (early === null || stream.destroying) return
        this._see({ host: early[2], port: early[1] })
        options.firewall(...early)
      }

      const connect = stream.connect.bind(stream)
      stream.connect = (socket, id, port, host, ...rest) => {
        if (this._may({ host, port })) return connect(socket, id, port, host, ...rest)
        stream.destroy()
        return stream
      }
      const changeRemote = stream.changeRemote.bind(stream)
      stream.changeRemote = (socket, id, port, host) => {
        if (this._may({ host, port })) return changeRemote(socket, id, port, host)
        stream.destroy()
        return Promise.resolve(false)
      }

      const { id } = stream
      this._streams.set(id, entry)
      stream.once('close', () => { if (this._streams.get(id) === entry) this._streams.delete(id) })
      return stream
    }
  }

  _see ({ host, port }) {
    if (this._isAllowed({ host, port })) return
    if (this._seen.size >= MAX_SEEN) this._seen.clear()
    this._seen.add(`${host}:${port}`)
  }

  _may ({ host, port }) {
    return this._isAllowed({ host, port }) || this._seen.has(`${host}:${port}`)
  }

  hold (id) {
    const entry = this._streams.get(id)
    if (entry) entry.hold = true
  }

  // The handshake is done once the caller has returned to hyperdht.
  release (id) {
    const entry = this._streams.get(id)
    if (!entry || !entry.hold) return
    setImmediate(() => {
      entry.hold = false
      entry.deliver()
    })
  }
}

// Not the relay's own network.
function isPublic ({ host, port }) {
  const [a, b] = String(host).split('.').map(Number)
  return port > 0 && a > 0 && a < 224 && a !== 10 && a !== 127 && !(a === 100 && b >= 64 && b < 128) && !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b < 32) && !(a === 192 && b === 168) && !(a === 198 && (b === 18 || b === 19))
}

module.exports = {
  isPublic,
  guard (dht, isAllowed) {
    if (!guards.has(dht)) guards.set(dht, new Guard(dht, isAllowed))
    return guards.get(dht)
  }
}
