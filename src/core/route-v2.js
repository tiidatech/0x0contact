import Hyperswarm from 'hyperswarm'
import { createMessage } from './message.js'
import { paceIncoming } from './receive-limits.js'
import { contactSeed, isRouteKey, parseInvitation, routeKeyPair, routeSeed, routeTopic } from './identity-v2.js'

// Networking for v2 routes (docs/adr/0005 section 4). The receiver announces a
// route's topic with the route key itself, and a sender talks only to a peer
// whose Noise-authenticated key is the key in the invitation. Anyone else who
// knows the invitation can join the topic but is dropped before any data.
//
// `swarmOptions` is passed to Hyperswarm (tests use a local testnet bootstrap).

// Starts receiving on one route. onConnection(conn) gets connections from senders.
export async function openRoute(rootSecret, index, onConnection, swarmOptions = {}) {
  const swarm = new Hyperswarm({ ...swarmOptions, seed: routeSeed(rootSecret, index) })
  const publicKey = routeKeyPair(rootSecret, index).publicKey
  swarm.on('connection', conn => {
    conn.on('error', () => {})
    onConnection(paceIncoming(conn))
  })
  const topic = routeTopic(publicKey)
  await swarm.join(topic, { server: true, client: false }).flushed()
  return { swarm, publicKey, topic, close: () => swarm.destroy() }
}

// Delivers one message to the holder of the invitation's route key.
// Resolves { status: 'sent' | 'unreachable' | 'invalid', rejected } where
// `rejected` counts peers on the topic that could not prove the route key.
export async function sendToInvitation(invitation, content, { rootSecret, contactIndex, timeoutMs = 15_000, flushMs = 3_000, swarmOptions = {} }) {
  const parsed = parseInvitation(invitation)
  if (!parsed) return { status: 'invalid', rejected: 0 }

  const swarm = new Hyperswarm({ ...swarmOptions, seed: contactSeed(rootSecret, contactIndex) })
  let rejected = 0
  let writing = false
  let settle
  const done = new Promise(resolve => { settle = resolve })

  swarm.on('connection', conn => {
    conn.on('error', () => {})
    if (!isRouteKey(conn.remotePublicKey, parsed.publicKey)) {
      rejected += 1
      conn.destroy()
      return
    }
    if (writing) {
      conn.destroy()
      return
    }
    writing = true
    conn.end(createMessage(content))
    const flushed = new Promise(resolve => conn.once('finish', resolve))
    const timeout = new Promise(resolve => setTimeout(resolve, flushMs))
    // 'finish' means written locally; like send.js, give the stream a moment to reach
    // the peer before the swarm is destroyed. 'sent' is not a delivery receipt (C04 adds ACKs).
    Promise.race([flushed, timeout])
      .then(() => new Promise(resolve => setTimeout(resolve, 500)))
      .then(() => settle('sent'))
  })

  swarm.join(routeTopic(parsed.publicKey), { server: false, client: true })
  const timer = setTimeout(() => settle('unreachable'), timeoutMs)
  const status = await done
  clearTimeout(timer)
  await swarm.destroy()
  return { status, rejected }
}
