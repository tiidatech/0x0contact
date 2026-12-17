import Hyperswarm from 'hyperswarm'

// All channels of this process share one DHT node (one UDP port). With a node each, opening a
// few PINs and contacts sent so much at once that requests got lost, and a new address took up
// to 15 s or more to become reachable (ADR 0014, third round). Keys stay different per channel.
// The same file is in the CLI and the worklet.

let current = null // { dht, users, close }

function adopt(dht) {
  dht.setMaxListeners?.(0) // every swarm adds its own
  const node = { dht, users: 0, close: dht.destroy.bind(dht) }
  dht.destroy = async () => {} // a swarm closes the node it uses; here the last user does
  return node
}

// Like new Hyperswarm(options). destroy() also ends the swarm's connections, and the node when
// nobody uses it any more. `options` about the node itself count only when it is created.
export function openSwarm(options) {
  const swarm = new Hyperswarm(current ? { ...options, dht: current.dht } : options)
  const node = current ??= adopt(swarm.dht)
  node.users++
  const listeners = ['network-change', 'network-update'].map(event => [event, node.dht.listeners(event).at(-1)])

  const destroySwarm = swarm.destroy.bind(swarm)
  let done = null
  swarm.destroy = (opts) => done ??= destroy(opts)
  async function destroy(opts) {
    try {
      await destroySwarm(opts)
    } finally {
      for (const conn of [...swarm._allConnections]) {
        conn.on('error', () => {})
        conn.destroy()
      }
      for (const [event, listener] of listeners) node.dht.off(event, listener)
      if (--node.users === 0) {
        if (current === node) current = null
        await node.close(opts)
      }
    }
  }
  return swarm
}

// Swarms opened from now on use a fresh node; the old one closes with its last user. For when
// the socket may be dead, as after an app was suspended.
export function renewNode() {
  current = null
}
