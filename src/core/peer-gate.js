import * as trustStore from '../storage/trust.js'

const { CONSENT } = trustStore

// How long the one-shot commands keep looking for the known device after another one answered.
const REFUSED_GRACE_MS = 10_000
// A device that was turned away may try again after this (it may have been allowed since).
const BAN_MS = 60_000

export const PEER_REFUSED = 'their device changed, or is not one you allowed'

// The one rule for direct PINs and contacts (ADR 0012), used by the web UI and MCP engine and by
// send, chat, pipe and listen. Returns { peer } for the device known on this channel (the first
// one ever is pinned). Any other is closed before anything is written to it or read from it and
// { rejected: key } is returned, or {} when it was denied earlier or cannot be checked.
// Through a relay the first device is only pinned when it proved that it knows the PIN
// (conn.proven, swarm.js); otherwise it waits for a decision like any other device.
export function admitPeer({ channelId, conn, peerInfo }) {
  conn.on('error', () => {})
  const key = conn.remotePublicKey?.toString('hex')
  let rejected
  if (key) {
    try {
      const { consent, keyChanged } = trustStore.check(channelId, key, CONSENT.allowed, { pin: conn.proven !== false })
      if (consent === CONSENT.allowed) {
        conn.sendProof?.()
        return { peer: { key, consent, keyChanged } }
      }
      if (consent !== CONSENT.denied) rejected = key
    } catch {} // an unreadable trust store trusts nobody
  }
  if (peerInfo?.ban) {
    peerInfo.ban(true) // Hyperswarm would otherwise dial it again at once
    setTimeout(() => peerInfo.ban(false), BAN_MS).unref?.()
  }
  conn.destroy?.()
  return rejected ? { rejected } : {}
}

// For send, chat and pipe. Returns admit(conn, peerInfo): true for the known device. After
// another one answered, the known one may still do so; `onRefused` runs if it has not within
// the grace period.
export function createPeerGate({ topic, onRefused, graceMs = REFUSED_GRACE_MS }) {
  const channelId = topic.toString('hex')
  let timer = null
  let live = 0

  return function admit(conn, peerInfo) {
    if (admitPeer({ channelId, conn, peerInfo }).peer) {
      clearTimeout(timer)
      timer = null
      live++
      conn.on('close', () => { live-- })
      return true
    }
    if (!timer && live === 0) timer = setTimeout(onRefused, graceMs)
    return false
  }
}
