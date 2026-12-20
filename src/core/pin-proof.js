import crypto from 'crypto'

// Proof that the other side knows the number and PIN (ADR 0014). Anyone who sees a channel's topic
// (a relay, a DHT node, whoever announces it first) could connect before anyone has used it; the
// topic is no secret to them, so this uses another hash of number and PIN. Bound to the handshake
// and the side, so it cannot be passed on to another connection or sent back. Each side sends it
// as its first frame on every connection (swarm.js); older versions ignore it. The CLI and the
// worklet have the same code (there: bare-crypto).
//
// Whoever knows the topic can search for the PIN offline, so a proof counts only for long PINs.
export const STRONG_PIN = 16

export function pinProof(number, pin) {
  return { key: crypto.createHash('sha256').update(`0x0-pin-proof-v1:${number}:${pin}`).digest(), strong: pin.length >= STRONG_PIN }
}

function mac(proof, conn, initiator) {
  return crypto.createHmac('sha256', proof.key).update(initiator ? 'initiator:' : 'responder:').update(conn.handshakeHash).digest('hex')
}

export function createProof(proof, conn) {
  return JSON.stringify({ version: '1', type: 'proof', mac: mac(proof, conn, conn.isInitiator) })
}

// Two MACs as 64 hex characters, in constant time: crypto.timingSafeEqual where there is one
// (Node), the same by hand where there is not (Bare).
const HEX_MAC = /^[0-9a-f]{64}$/
function sameMac(got, expected) {
  if (typeof got !== 'string' || !HEX_MAC.test(got)) return false
  if (typeof crypto.timingSafeEqual === 'function' && typeof Buffer !== 'undefined') {
    return crypto.timingSafeEqual(Buffer.from(got, 'hex'), Buffer.from(expected, 'hex'))
  }
  let diff = 0
  for (let i = 0; i < expected.length; i++) diff |= got.charCodeAt(i) ^ expected.charCodeAt(i)
  return diff === 0
}

// 'proof' (valid), 'bad' (a proof frame that is not: made up, from another connection, or our
// own sent back) or 'other' (another frame).
export function readProof(proof, conn, data) {
  let frame
  try { frame = JSON.parse(data.toString()) } catch { return 'other' }
  if (frame?.type !== 'proof') return 'other'
  return sameMac(frame.mac, mac(proof, conn, !conn.isInitiator)) ? 'proof' : 'bad'
}

// What the peer's first frame says: 'proven' (a valid proof on a long PIN), 'weak' (valid, on a
// short PIN, which anyone who saw the topic could have found), 'bad' or 'other' (as readProof).
export function classifyProof(proof, conn, data) {
  const result = readProof(proof, conn, data)
  if (result !== 'proof') return result
  return proof.strong ? 'proven' : 'weak'
}

// The web chat page's proof, version 2 (cli/src/core/webrtc-host.js, webchat/src/derive.mjs): the
// same key as above, bound to the side ('guest' or 'host') and the handshake. Version 1 is keyed
// with the topic, which proves nothing to someone who has seen it.
export function webChatProof(proof, role, handshakeHash) {
  return crypto.createHmac('sha256', proof.key).update(`0x0-webrtc-v2:${role}`).update(handshakeHash).digest()
}
