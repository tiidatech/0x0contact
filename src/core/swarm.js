import crypto from 'crypto'
import Hyperswarm from 'hyperswarm'
import * as peerSecret from '../storage/peer-secret.js'
import { startWebHost } from './webrtc-host.js'

// One swarm per channel, with a key derived from this device's secret and the
// channel topic: stable across restarts (so peers can pin it) but different on
// every channel (so PINs cannot be linked to each other).
export function createSwarm(topic) {
  const seed = crypto.createHmac('sha256', peerSecret.load()).update(topic).digest()
  return new Hyperswarm({ seed })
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
