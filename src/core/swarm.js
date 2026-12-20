import crypto from 'crypto'
import Hyperswarm from 'hyperswarm'
import './net-init.js' // before any DHT node: a sandbox may refuse to watch network interfaces
import * as peerSecret from '../storage/peer-secret.js'
import { startWebHost } from './webrtc-host.js'
import { watchNetwork, PUBLIC_TIMEOUT_MS, NO_UDP_LINES, NO_UDP_TEXT, SHORT_PIN_LINES, SHORT_PIN_TEXT } from './network-check.js'
import { classifyProof, createProof } from './pin-proof.js'
import { openSwarm } from './shared-node.js'
import { relayUrl, publicRelays } from './relay-setting.js'
import { PublicSwarm } from '../public-relays/swarm.js'
import { EventEmitter } from 'events'
import { paceIncoming, frameSize } from './receive-limits.js'
import relayClient from '../relay/client.cjs'

// One swarm per channel, with a key derived from this device's secret and the
// channel topic: stable across restarts (so peers can pin it) but different on
// every channel (so PINs cannot be linked by key). They share one DHT node, so one port.
// `proof` is pinProof(number, pin) of the channel. On every connection, direct or through a
// relay, the proofs are exchanged before the swarm hands it over (exchangeProofs), and
// `conn.proof` says what the peer's showed (peer-gate.js decides with it).
// own: the topic is one of this device's PINs (it listens there); otherwise someone else's (it dials).
export function createSwarm(topic, proof, { own = false } = {}) {
  const seed = crypto.createHmac('sha256', peerSecret.load()).update(topic).digest()
  // A connection the other side closed before its first frame: most likely it did not let us in
  // (pipe says so). Told as 'closed-before-proof' on the swarm returned.
  const early = conn => swarm.emit('closed-before-proof', conn)
  let swarm = relayUrl() ? relayed(seed, proof, early) : proveFirst(openSwarm({ seed, ...testBootstrap() }), proof, early)
  // Only on 16-character PINs: from the address a relay shows, anyone could find a shorter one.
  const relays = proof.strong ? publicRelays() : null
  // Someone else's short PIN, with public relays on: say why, if UDP does not answer.
  const shortPin = !own && !proof.strong && !!publicRelays()
  const usual = swarm
  if (relays) swarm = new BothSwarm([swarm, new PublicSwarm({ seed, relays, own, prepare: (conn, ready) => exchangeProofs(conn, proof, ready, { viaRelay: true, onEarlyClose: early }) })])
  // Before any command's handlers: every device is read at a bounded pace (receive-limits.js).
  swarm.on('connection', conn => paceIncoming(conn))
  swarm.network = watchNetwork(swarm, relays ? { timeoutMs: PUBLIC_TIMEOUT_MS } : undefined)
  // The usual way alone: with public relays on, whether only they get through from here.
  swarm.usual = relays && !relayUrl() ? watchNetwork(usual) : swarm.network
  swarm.network.lines = shortPin ? SHORT_PIN_LINES : NO_UDP_LINES
  swarm.network.text = shortPin ? SHORT_PIN_TEXT : NO_UDP_TEXT
  return swarm
}

// The usual way and public relays (ADR 0016) at once, as one swarm: whichever connects. A peer may
// come over both; the commands take one connection per peer anyway.
class BothSwarm extends EventEmitter {
  constructor(parts) {
    super()
    this.parts = parts
    this.keyPair = parts[0].keyPair
    this.destroyed = false
    const stats = { requests: {} }
    Object.defineProperty(stats.requests, 'responses', { get: () => parts.reduce((sum, p) => sum + p.dht.stats.requests.responses, 0) })
    this.dht = { stats }
    for (const part of parts) part.on('connection', (conn, info) => { if (!this.destroyed) this.emit('connection', conn, info) })
  }

  join(topic, options) {
    const sessions = this.parts.map(part => part.join(topic, options))
    const session = {
      destroyed: false,
      // Announced as soon as one way is: without UDP the other may take long to give up.
      flushed: () => Promise.any(sessions.map(s => s.flushed())).catch(() => true).then(() => true),
      refresh: (options) => Promise.allSettled(sessions.map(s => s.refresh(options))),
      destroy: () => { session.destroyed = true; return Promise.allSettled(sessions.map(s => s.destroy())) }
    }
    return session
  }

  async destroy(options) {
    if (this.destroyed) return
    this.destroyed = true
    await Promise.allSettled(this.parts.map(part => part.destroy(options)))
  }
}

// For networks that block UDP: the DHT node is in a relay (ADR 0014).
function relayed(seed, proof, onEarlyClose) {
  const prepare = (conn, ready, peerInfo) => exchangeProofs(conn, proof, ready, { viaRelay: true, peerInfo, onEarlyClose })
  return new relayClient.RelaySwarm(Hyperswarm, { seed, url: relayUrl(), prepare })
}

// A direct connection is handed over (Hyperswarm's 'connection') only after the proofs, as
// through a relay. The swarm itself stays as it is (keepAnnounced, shared-node.js).
function proveFirst(swarm, proof, onEarlyClose) {
  const emit = swarm.emit.bind(swarm)
  swarm.emit = (event, ...args) => {
    if (event !== 'connection') return emit(event, ...args)
    const [conn, peerInfo] = args
    exchangeProofs(conn, proof, () => emit('connection', conn, peerInfo), { peerInfo, onEarlyClose })
    return true
  }
  return swarm
}

// Long enough for a slow line. Older versions say hello at once, so only silent ones wait it out.
const PROOF_TIMEOUT_MS = 5_000
const MAX_PROOF_BYTES = 4096
// A device that sent a false proof may try again after this.
const BAN_MS = 60_000

// Sends our proof, before anything else, and reads the peer's first frame. Sets on conn:
//   proof: 'proven' (a valid proof on a long PIN), 'weak' (valid, short PIN), 'none' (the first
//          frame was something else, as from versions up to 1.6, or nothing came in time) or
//          'bad' (a proof frame that is false: made up, from another connection, or ours sent
//          back). A bad one is closed here and never handed over.
//   proven: proof === 'proven'. viaRelay: it came through a relay (own or public).
//   pinStrong: the PIN is long enough for a proof to count.
// ready() runs in the same tick, so no later frame is missed. A first frame that is not a proof
// is put back for the handler. Versions 1.7 to 1.9.5 (and the apps from build 21) send their
// proof only after they let us in, which they do on ours, so both ways meet. Our proof is out,
// so sendProof() has nothing left to do. onEarlyClose(conn): it closed before the peer's first frame.
export function exchangeProofs(conn, proof, ready, { viaRelay = false, peerInfo, onEarlyClose } = {}) {
  conn.sendProof = () => {}
  conn.viaRelay = viaRelay
  conn.pinStrong = proof.strong
  let settled = false
  const settle = (result) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    conn.off('data', onData)
    conn.proof = result
    conn.proven = result === 'proven'
    if (result === 'bad') {
      if (peerInfo?.ban) {
        peerInfo.ban(true)
        setTimeout(() => peerInfo.ban(false), BAN_MS).unref?.()
      }
      conn.destroy()
      return
    }
    if (conn.destroyed) return
    // Kept until the handler reads: what came after the proof waits for it.
    conn.pause?.()
    ready()
  }
  const onData = (data) => {
    // A proof is about 120 bytes; a larger first frame is not parsed as one (parseMessage bounds it).
    const result = frameSize(data) > MAX_PROOF_BYTES ? 'other' : classifyProof(proof, conn, data)
    if (result === 'other') conn.unshift(data)
    settle(result === 'other' ? 'none' : result)
  }
  const timer = setTimeout(() => settle('none'), PROOF_TIMEOUT_MS)
  conn.on('error', () => {})
  conn.on('data', onData)
  conn.once('close', () => {
    if (!settled) onEarlyClose?.(conn)
    settled = true
    clearTimeout(timer)
  })
  conn.write(createProof(proof, conn))
}

// For the commands that wait for one peer: Hyperswarm looks once and then again after 10 minutes,
// so look again after 2, 5, 10, 20 and then every 30 s while `wanted()` says so.
const LOOK_AGAIN_MS = [2_000, 3_000, 5_000, 10_000, 10_000, 30_000]
export function keepLooking(session, server, wanted) {
  const again = (i) => setTimeout(() => {
    if (session.destroyed) return
    if (wanted()) Promise.resolve(session.refresh({ client: true, server })).catch(() => {})
    again(Math.min(i + 1, LOOK_AGAIN_MS.length - 1))
  }, LOOK_AGAIN_MS[i]).unref()
  again(0)
}

// Every process of this home announces one of my PINs with the same key (derived from the device
// secret and the topic), so one that leaves takes the address away from all of them: the DHT forgets
// that key on the topic, and the nodes that relay to it forget its server. Hyperswarm announces the
// topic again only after 10 minutes, the server after about 5. So a receiver (listen, mcp, web)
// announces both again this often, whatever ran next to it and in which order.
export const ANNOUNCE_AGAIN_MS = Number(process.env.ZX0_TEST_ANNOUNCE_MS) || 30_000
export function keepAnnounced(swarm, session) {
  const timer = setInterval(() => {
    if (swarm.destroyed || session.destroyed) return clearInterval(timer)
    for (const part of swarm.parts ?? [swarm]) {
      try { part.server?.refresh?.() } catch {}
    }
    Promise.resolve(session.refresh({ client: true, server: true })).catch(() => {})
  }, ANNOUNCE_AGAIN_MS)
  timer.unref?.()
  return session
}

// How a short-lived command leaves one of my own PINs (approve, a pipe or chat there): when a
// receiver of this home is on that PIN by then (`servedElsewhere()`), the topic is left announced
// for it (Hyperswarm's destroy({ force }) does not unannounce it). Its server still says goodbye
// to the nodes that relay to it: the receiver's keepAnnounced puts that back.
export function leaveOwn(swarm, servedElsewhere) {
  let force = false
  try { force = !!servedElsewhere() } catch {}
  return Promise.resolve(swarm.destroy(force ? { force: true } : undefined)).catch(() => {})
}

// A swarm with a throwaway key that joins nothing, to see whether the network answers (doctor).
export function createProbe() {
  const swarm = relayUrl() ? new relayClient.RelaySwarm(Hyperswarm, { url: relayUrl() }) : new Hyperswarm(testBootstrap())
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
export function openChannel(topic, proof, onConnection) {
  const swarm = createSwarm(topic, proof, { own: true })
  swarm.on('connection', onConnection)
  const web = startWebHost({ topic, keyPair: swarm.keyPair, proof, onConnection: (conn, info) => onConnection(paceIncoming(conn), info) })
  const destroySwarm = swarm.destroy.bind(swarm)
  swarm.destroy = () => { web.close(); return destroySwarm() }
  return swarm
}
