import crypto from 'crypto'

// Proof that the other side knows the number and PIN (ADR 0014). A relay sees a channel's topic
// before anyone has used it and could connect first; the topic is no secret to it, so this uses
// another hash of number and PIN. Bound to the handshake and the side, so it cannot be passed on
// to another connection or sent back. It is the first frame on a connection; older versions
// ignore it. The CLI and the worklet have the same code (there: bare-crypto).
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

// 'proof' (valid), 'bad' (a proof frame that is not) or 'other' (another frame).
export function readProof(proof, conn, data) {
  let frame
  try { frame = JSON.parse(data.toString()) } catch { return 'other' }
  if (frame?.type !== 'proof') return 'other'
  return frame.mac === mac(proof, conn, !conn.isInitiator) ? 'proof' : 'bad'
}
