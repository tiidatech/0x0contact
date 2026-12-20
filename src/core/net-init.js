import { EventEmitter } from 'events'
import { createRequire } from 'module'
import os from 'os'

// Some managed sandboxes (AI agent hosts among them) let a program use UDP but not watch the
// machine's network interfaces: udx-native asks for that with a netlink/route socket and gets
// `EPERM: operation not permitted` (udx_napi_interface_event_init), thrown while the DHT node is
// created, before anything is sent. The node only watches to notice a new network and look again,
// so here it gets a watcher that lists the interfaces once and never reports a change. Other
// errors are not ours to hide and go on as they were. Where UDP itself is refused too, this notes
// it (udpRefused), so the commands can say so instead of "this network seems to block UDP".

const NOT_PERMITTED = new Set(['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EAFNOSUPPORT', 'EPROTONOSUPPORT'])

// An error that says this environment forbids the network access, not that something broke.
export function isNotPermitted(error) {
  return !!error && NOT_PERMITTED.has(error.code)
}

// The same udx-native the DHT node loads (hyperswarm → hyperdht → dht-rpc → udx-native).
function udxRequire() {
  let require = createRequire(import.meta.url)
  for (const name of ['hyperswarm', 'hyperdht', 'dht-rpc']) require = createRequire(require.resolve(name))
  return require
}

// What os.networkInterfaces() can still tell, in udx's shape; nothing if that is refused too.
function listOnce() {
  try {
    return Object.entries(os.networkInterfaces()).flatMap(([name, addrs]) => (addrs || []).map(a => ({
      name, host: a.address, family: a.family === 'IPv6' || a.family === 6 ? 6 : 4, internal: a.internal
    })))
  } catch {
    return []
  }
}

class FixedInterfaces extends EventEmitter {
  constructor() {
    super()
    this.interfaces = listOnce()
    this.fixed = true
  }

  watch() { return this }
  unwatch() { return this }
  async destroy() { this.emit('close') }
  [Symbol.iterator]() { return this.interfaces[Symbol.iterator]() }
}

let watchRefused = false
let udpError = null
let bound = false
const refusedListeners = new Set()

// Whether this process had to do without watching interfaces (for doctor).
export const interfacesFixed = () => watchRefused

// The error with which this environment refused a UDP socket, or null. Without UDP the DHT node
// gets no reply, which looks like a blocked network: this tells the two apart.
// A socket that did bind clears it: dht-rpc tries its usual port first and then any.
// The first time it is asked and true, the listeners hear it, before the caller acts on it.
export function udpRefused() {
  const error = bound ? null : udpError
  if (error && refusedListeners.size) {
    const listeners = [...refusedListeners]
    refusedListeners.clear()
    for (const fn of listeners) fn()
  }
  return error
}

// fn() once, when a UDP socket is first refused.
export function onUdpRefused(fn) {
  if (udpRefused()) fn()
  else refusedListeners.add(fn)
}

export function installNetFallback(require = udxRequire()) {
  const UDX = require('udx-native')
  const proto = UDX.prototype
  if (proto.watchNetworkInterfaces.zx0Fallback) return

  // dht-rpc binds its sockets in the background and leaves the failure unsaid: note it here.
  const Socket = require('udx-native/lib/socket')
  const bind = Socket.prototype.bind
  Socket.prototype.bind = function (...args) {
    try {
      const result = bind.apply(this, args)
      bound = true
      return result
    } catch (error) {
      if (isNotPermitted(error) && !udpError) {
        udpError = error
        // After the retry with any port, which comes in the same tick.
        setImmediate(udpRefused)
      }
      throw error
    }
  }

  const watch = proto.watchNetworkInterfaces
  const list = proto.networkInterfaces
  let refused = false // for this UDX: once refused, not asked again
  const refuse = (error) => {
    if (!isNotPermitted(error)) throw error
    refused = watchRefused = true
  }
  proto.watchNetworkInterfaces = function (onchange) {
    if (!refused) {
      try {
        return watch.call(this, onchange)
      } catch (error) {
        refuse(error)
      }
    }
    return new FixedInterfaces() // never changes, so onchange is never called
  }
  proto.watchNetworkInterfaces.zx0Fallback = true
  proto.networkInterfaces = function () {
    if (!refused) {
      try {
        return list.call(this)
      } catch (error) {
        refuse(error)
      }
    }
    return listOnce()
  }
}

installNetFallback()
