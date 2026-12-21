import crypto from 'crypto'
import WebSocket from 'ws'
import { relayUrl } from './relay-setting.js'
import NoiseSecretStream from '@hyperswarm/secret-stream'
import { dataChannelStream } from './datachannel-stream.js'
import { webChatProof } from './pin-proof.js'

export const SIGNAL_URL = process.env.ZX0_SIGNAL_URL || 'wss://signal.0x0.contact'
const ICE_SERVERS = [{ urls: 'stun:stun.cloudflare.com:3478' }]
const MAX_PEERS = 8
const HANDSHAKE_TIMEOUT_MS = 30_000
const MAX_RETRY_MS = 60_000
const CLAIMED_RETRY_MS = 5 * 60_000

// The signaling room for a channel: a hash of its topic, so the signaling
// service never learns the number or PIN. The web chat page derives the same id.
export function roomId (topic) {
  return crypto.createHash('sha256').update(`0x0-signal-v1:${topic.toString('hex')}`).digest('hex')
}

// After the Noise handshake each side proves it knows the channel's topic (so the
// number and PIN), bound to this session's handshake hash. The room id is only a
// hash of the topic, so without this anyone who saw a room id (the signaling
// service included) could connect without the PIN. The web chat page computes
// the same value (webchat/src/client.mjs). This is version 1, from pages before
// version 2 (pin-proof.js webChatProof), which is keyed with another hash of number
// and PIN and so also proves the PIN to whoever has seen the topic.
export function channelProof (topic, role, handshakeHash) {
  return crypto.createHmac('sha256', topic).update(`0x0-webrtc-v1:${role}`).update(handshakeHash).digest()
}

// What the signaling service asks the agent to sign: proof of the key it joins the room with.
// A room belongs to nobody (anyone who knows the address can compute its id), so other keys
// may be in it too. Browsers are told the keys present and pick the one they talked to before,
// or on a first visit one that proves the PIN (version 2 below); see workers/signal/src/room.ts.
export function signChallenge (room, nonce, secretKey) {
  // secretKey is libsodium's seed || publicKey; Node signs from the seed (PKCS#8).
  const der = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), secretKey.subarray(0, 32)])
  const key = crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' })
  return crypto.sign(null, Buffer.from(`0x0-signal-v1:${room}:${nonce}`), key).toString('hex')
}

// Lets browsers reach a channel over WebRTC. Waits in the channel's signaling
// room, answers offers, and once the Noise handshake with the channel's own key
// pair completes on the data channel, hands the stream to onConnection exactly
// like a Hyperswarm connection (same class, same remotePublicKey), so pinning,
// consent and message handling are unchanged. The signaling service sees only
// offers, answers and ICE candidates; it cannot read or alter messages.
//
// Does nothing when node-datachannel (an optional dependency) is missing or
// ZX0_WEB_CHAT=off.
// Web chat is on unless ZX0_WEB_CHAT=off (Agent Safe Mode sets that unless ZX0_WEB_CHAT=on).
// Off behind a relay: it needs UDP, and a browser cannot prove that it knows the PIN (pin-proof.js).
export const webChatEnabled = () => process.env.ZX0_WEB_CHAT !== 'off' && !relayUrl()

// `proof`: pinProof(number, pin) of the channel, for version 2 of the page's proof.
export function startWebHost ({ topic, keyPair, proof, onConnection, signalUrl = SIGNAL_URL, rtc = loadRtc, iceServers = ICE_SERVERS, claimedRetryMs = CLAIMED_RETRY_MS }) {
  if (!webChatEnabled()) return { close () {} }
  const room = roomId(topic)
  const peers = new Map() // guest id -> { pc, open, timer }
  const rtcLoaded = rtc()
  let RTCPeerConnection = null
  let closed = false
  let ws = null
  let retryTimer = null
  let retryMs = 1000

  async function connect () {
    RTCPeerConnection = await rtcLoaded
    if (!RTCPeerConnection || closed) return
    ws = new WebSocket(`${signalUrl}/room/${room}?role=host`)
    ws.on('message', (raw) => {
      let msg
      try { msg = JSON.parse(raw) } catch { return }
      handle(msg)
    })
    ws.on('error', () => {})
    ws.on('close', (code) => {
      ws = null
      if (closed) return
      // 4003 from a signaling service before rooms took several keys: another key claimed this
      // room first. The current service lets every key in, so keep asking, slowly, and say nothing.
      if (code === 4003) {
        retryTimer = setTimeout(connect, claimedRetryMs * (0.5 + Math.random()))
        return
      }
      // Jitter, so many PINs (or many agents after an outage) do not reconnect in lockstep.
      retryTimer = setTimeout(connect, retryMs * (0.5 + Math.random()))
      retryMs = Math.min(retryMs * 2, MAX_RETRY_MS)
    })
  }

  function send (msg) {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg))
  }

  function handle (msg) {
    if (msg.type === 'ready') {
      retryMs = 1000
    } else if (msg.type === 'challenge' && typeof msg.nonce === 'string') {
      send({ type: 'auth', publicKey: keyPair.publicKey.toString('hex'), signature: signChallenge(room, msg.nonce, keyPair.secretKey) })
    } else if (msg.type === 'signal' && typeof msg.from === 'string') {
      onSignal(msg.from, msg.data)
    } else if (msg.type === 'leave' && !peers.get(msg.from)?.open) {
      drop(msg.from)
    }
  }

  async function onSignal (from, data) {
    let peer = peers.get(from)
    if (!peer) {
      if (data?.sdp?.type !== 'offer' || peers.size >= MAX_PEERS) return
      const pc = new RTCPeerConnection({ iceServers })
      peer = { pc, open: false, timer: setTimeout(() => { if (!peers.get(from)?.open) drop(from) }, HANDSHAKE_TIMEOUT_MS) }
      peers.set(from, peer)
      pc.onicecandidate = (event) => {
        if (event.candidate) send({ type: 'signal', to: from, data: { candidate: event.candidate.toJSON?.() ?? event.candidate } })
      }
      pc.ondatachannel = (event) => accept(from, peer, event.channel)
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') drop(from)
      }
    }
    try {
      if (data?.sdp) {
        await peer.pc.setRemoteDescription(data.sdp)
        if (data.sdp.type === 'offer') {
          await peer.pc.setLocalDescription(await peer.pc.createAnswer())
          send({ type: 'signal', to: from, data: { sdp: peer.pc.localDescription } })
        }
      } else if (data?.candidate) {
        await peer.pc.addIceCandidate(data.candidate)
      }
    } catch {
      drop(from)
    }
  }

  function accept (from, peer, channel) {
    // One data channel per peer connection, so the peer cap also caps Noise streams.
    if (peer.channel || channel.label !== '0x0') {
      try { channel.close() } catch {}
      return
    }
    peer.channel = channel
    const noise = new NoiseSecretStream(false, dataChannelStream(channel), { keyPair })
    noise.on('error', () => {})
    noise.on('close', () => drop(from))
    noise.opened.then((ok) => {
      if (!ok || closed || peers.get(from) !== peer) return noise.destroy()
      // The guest's first frame must prove it knows the PIN; nothing reaches the
      // engine before that. (HANDSHAKE_TIMEOUT_MS drops a guest that never sends it.)
      // Version 2 counts as a proof of the PIN for the peer gate (peer-gate.js), as on
      // a Hyperswarm connection; version 1 does not. The answer is in the guest's version.
      const hash = noise.handshakeHash
      noise.once('data', (data) => {
        const same = (expected) => data.byteLength === expected.byteLength && crypto.timingSafeEqual(data, expected)
        const version = proof && same(webChatProof(proof, 'guest', hash)) ? 2 : same(channelProof(topic, 'guest', hash)) ? 1 : 0
        if (!version) return noise.destroy()
        noise.write(version === 2 ? webChatProof(proof, 'host', hash) : channelProof(topic, 'host', hash))
        noise.sendProof = () => {}
        noise.viaRelay = false
        noise.pinStrong = !!proof?.strong
        noise.proof = version === 2 ? (proof.strong ? 'proven' : 'weak') : 'none'
        noise.proven = noise.proof === 'proven'
        peer.open = true
        clearTimeout(peer.timer)
        onConnection(noise)
      })
    }, () => noise.destroy())
  }

  function drop (from) {
    const peer = peers.get(from)
    if (!peer) return
    peers.delete(from)
    clearTimeout(peer.timer)
    try { peer.pc.close() } catch {}
  }

  connect()
  return {
    close () {
      closed = true
      clearTimeout(retryTimer)
      try { ws?.close() } catch {}
      for (const id of peers.keys()) drop(id)
    }
  }
}

async function loadRtc () {
  try {
    return (await import('node-datachannel/polyfill')).RTCPeerConnection
  } catch {
    return null
  }
}
