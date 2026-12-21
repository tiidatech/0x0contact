import crypto from 'crypto'
import * as trustStore from '../storage/trust.js'
import * as peerSecret from '../storage/peer-secret.js'

const { CONSENT } = trustStore

// How long the one-shot commands keep looking for the known device after another one answered.
const REFUSED_GRACE_MS = 10_000
// A device that was turned away may try again after this (it may have been allowed since).
const BAN_MS = 60_000

export const PEER_REFUSED = 'their device changed, or is not one you allowed'
// The first device that answered did not prove it knows the PIN.
export const PEER_UNPROVEN = 'the device that answered did not prove it knows the PIN (it may be an older 0x0)'

// The one rule for direct PINs and contacts (ADR 0012), used by the web UI and MCP engine and by
// send, chat, pipe and listen. Returns { peer } for the device known on this channel, or a new
// one that is let in (pinned). Any other is closed before anything is written to it or read from
// it and { rejected: key, first? } is returned (`first`: no device is known there yet), or
// { held: true, first? } when another device already waits there and keeps the place, or {} when
// it was denied earlier or cannot be checked.
// A new device is pinned only when it proved that it knows a long PIN (conn.proof, swarm.js).
// Directly on a short PIN, where a proof would count for nothing, the first one still is, as
// unverified ('tofu-short'). Any other first device waits for a decision. A false proof never
// gets here: it was closed (swarm.js); should one come all the same, it is closed.
// `peer.how`: how the device was let in (trust.js), for MCP's sender.pin_proof.
export function admitPeer({ channelId, conn, peerInfo }) {
  conn.on('error', () => {})
  const key = conn.remotePublicKey?.toString('hex')
  let rejected
  let first = false
  let held = false
  if (key && conn.proof !== 'bad') {
    try {
      const how = firstHow(conn)
      const result = trustStore.check(channelId, key, CONSENT.allowed, { pin: !!how, how, proven: conn.proof === 'proven' })
      debug(channelId, key, conn, result.consent)
      if (result.consent === CONSENT.allowed) {
        conn.sendProof?.()
        return { peer: { key, consent: result.consent, keyChanged: result.keyChanged, ...(result.how ? { how: result.how } : {}) } }
      }
      if (result.consent !== CONSENT.denied) {
        // `held`: another device already waits there and keeps the place (trust.js), so this one
        // is not shown as waiting: its key could not be decided about.
        if (result.held) held = true
        else rejected = key
        first = !!result.first
      }
    } catch {} // an unreadable trust store trusts nobody
  }
  if (peerInfo?.ban) {
    peerInfo.ban(true) // Hyperswarm would otherwise dial it again at once
    setTimeout(() => peerInfo.ban(false), BAN_MS).unref?.()
  }
  conn.destroy?.()
  return { ...(rejected ? { rejected } : {}), ...(held ? { held } : {}), ...(first ? { first } : {}) }
}

// How a device that is new on a channel may be pinned, or null: it waits.
function firstHow(conn) {
  if (conn.proof === 'proven') return 'proof'
  if (!conn.viaRelay && conn.pinStrong === false && (conn.proof === 'none' || conn.proof === 'weak')) return 'tofu-short'
  return null
}

// What sender.pin_proof says of a device let in (MCP): records from before `how` say nothing.
export function pinProofOf(peer) {
  return peer?.how === 'proof' ? 'proved' : peer?.how === 'owner' ? 'owner_allowed' : 'unverified'
}

// ZX0_DEBUG=on: one line on stderr per device that connects, so a person can tell "not connected"
// from "connected but waiting for a decision". The channel is shown as a tag keyed with this
// machine's secret: a plain hash of the channel id would let anyone with the log and the number
// search for a short PIN.
function debug(channelId, key, conn, consent) {
  if (!/^(on|1|true)$/i.test(process.env.ZX0_DEBUG || '')) return
  const channel = crypto.createHmac('sha256', peerSecret.load()).update(`0x0-debug-v1:${channelId}`).digest('hex').slice(0, 8)
  const via = conn.viaPublicRelays ? 'public relays' : conn.viaRelay ? 'relay' : 'direct'
  const proof = PROOF_TEXT[conn.proof] ?? 'did not prove the PIN'
  process.stderr.write(`// debug: channel ${channel}, device ${key.slice(0, 8)} via ${via}, ${proof}, ${consent === CONSENT.allowed ? 'let in' : consent === CONSENT.denied ? 'turned away (denied before)' : 'waiting for your decision'}\n`)
}
const PROOF_TEXT = { proven: 'proved the PIN', weak: 'proved a short PIN (counts for nothing)', none: 'did not prove the PIN' }

// For send, chat and pipe. Returns admit(conn, peerInfo): true for the known device. After
// another one answered, the known one may still do so; `onRefused` runs if it has not within
// the grace period, with { first: true } when no device was known there (it did not prove the PIN).
export function createPeerGate({ topic, onRefused, graceMs = REFUSED_GRACE_MS }) {
  const channelId = topic.toString('hex')
  let timer = null
  let live = 0

  let first = false
  return function admit(conn, peerInfo) {
    const result = admitPeer({ channelId, conn, peerInfo })
    if (result.first) first = true
    if (result.peer) {
      clearTimeout(timer)
      timer = null
      live++
      conn.on('close', () => { live-- })
      return true
    }
    if (!timer && live === 0) timer = setTimeout(() => onRefused({ first }), graceMs)
    return false
  }
}
