import crypto from 'crypto'
import Hyperswarm from 'hyperswarm'
import * as peerSecret from '../storage/peer-secret.js'
import { startWebHost } from './webrtc-host.js'
import { watchNetwork } from './network-check.js'

// One swarm per channel, with a key derived from this device's secret and the
// channel topic: stable across restarts (so peers can pin it) but different on
// every channel (so PINs cannot be linked to each other).
export function createSwarm(topic) {
  const seed = crypto.createHmac('sha256', peerSecret.load()).update(topic).digest()
  const swarm = new Hyperswarm({ seed, ...testBootstrap() })
  swarm.network = watchNetwork(swarm)
  return swarm
}

// A swarm with a throwaway key that joins nothing, to see whether the network answers (doctor).
export function createProbe() {
  const swarm = new Hyperswarm(testBootstrap())
  swarm.network = watchNetwork(swarm)
  return swarm
}

// Tests only: ZX0_TEST_BOOTSTRAP=host:port[,host:port] points the DHT at a local testnet
// (hyperdht/testnet.js) instead of the public bootstrap nodes.
function testBootstrap() {
  const value = process.env.ZX0_TEST_BOOTSTRAP
  if (!value) return {}
  const bootstrap = value.split(',').map(entry => {
    const [host, port] = entry.trim().split(':')
    return { host, port: Number(port) }
  }).filter(node => node.host && Number.isInteger(node.port))
  return bootstrap.length ? { bootstrap } : {}
}

// A channel this device receives on: the swarm plus the web chat host, so
// browsers (WebRTC) and Hyperswarm peers reach the same onConnection handler.
// The returned swarm's destroy() closes both.
export function openChannel(topic, onConnection) {
  const swarm = createSwarm(topic)
  swarm.on('connection', onConnection)
  const web = startWebHost({ topic, keyPair: swarm.keyPair, onConnection })
  const destroySwarm = swarm.destroy.bind(swarm)
  swarm.destroy = () => { web.close(); return destroySwarm() }
  return swarm
}
