import crypto from 'crypto'
import * as trustStore from '../storage/trust.js'
import * as peerSecret from '../storage/peer-secret.js'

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
      debug(channelId, key, conn, consent)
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

// ZX0_DEBUG=on: one line on stderr per device that connects, so a person can tell "not connected"
// from "connected but waiting for a decision". The channel is shown as a tag keyed with this
// machine's secret: a plain hash of the channel id would let anyone with the log and the number
// search for a short PIN.
function debug(channelId, key, conn, consent) {
  if (!/^(on|1|true)$/i.test(process.env.ZX0_DEBUG || '')) return
  const channel = crypto.createHmac('sha256', peerSecret.load()).update(`0x0-debug-v1:${channelId}`).digest('hex').slice(0, 8)
  const via = conn.viaPublicRelays ? 'public relays' : 'direct'
  const proof = conn.proven === true ? 'proved the PIN' : conn.proven === false ? 'did not prove the PIN' : 'no proof needed'
  process.stderr.write(`// debug: channel ${channel}, device ${key.slice(0, 8)} via ${via}, ${proof}, ${consent === CONSENT.allowed ? 'let in' : consent === CONSENT.denied ? 'turned away (denied before)' : 'waiting for your decision'}\n`)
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
