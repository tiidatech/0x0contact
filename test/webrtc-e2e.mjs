/**
 * Manual end-to-end test of the web chat path (not part of `npm test`):
 * the engine waits on a PIN (Hyperswarm + signaling room), a WebRTC guest in
 * Node (standing in for the browser) joins through the signaling service,
 * runs Noise over the data channel, and messages go both ways.
 *
 *   ZX0_SIGNAL_URL=ws://127.0.0.1:8787 node test/webrtc-e2e.mjs   # against `wrangler dev`
 *   node test/webrtc-e2e.mjs                                       # against signal.0x0.contact
 *
 * Add ZX0_TEST_BOOTSTRAP=<a local hyperdht testnet> to keep the agent off the public DHT.
 */
import assert from 'assert'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { EventEmitter } from 'events'
import WebSocket from 'ws'
import NoiseSecretStream from '@hyperswarm/secret-stream'
import { RTCPeerConnection } from 'node-datachannel/polyfill'

const home = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-webrtc-e2e-'))
process.env.HOME = home
process.env.USERPROFILE = home
process.env.APPDATA = home
const SIGNAL = process.env.ZX0_SIGNAL_URL || 'wss://signal.0x0.contact'
const ORIGIN = SIGNAL.startsWith('ws://') ? 'http://localhost:8790' : 'https://0x0.contact'

const identityStore = await import('../src/storage/identity.js')
const { createApiHandler } = await import('../src/web/api.js')
const { channelSecret } = await import('../src/core/channel.js')
const { roomId, channelProof } = await import('../src/core/webrtc-host.js')
const { pinProof, webChatProof } = await import('../src/core/pin-proof.js')
const { dataChannelStream } = await import('../src/core/datachannel-stream.js')
const { createMessage, parseMessage } = await import('../src/core/message.js')

const { identity } = identityStore.loadOrCreate()
class FakeWs extends EventEmitter {
  OPEN = 1
  readyState = 1
  events = []
  send (raw) { this.events.push(JSON.parse(raw)) }
}
const ws = new FakeWs()
const engine = createApiHandler(ws)
const pin = await engine.dispatch({ cmd: 'pin.create', label: 'web' })
const topic = channelSecret(identity.number, pin.value)
const t0 = Date.now()
const elapsed = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`
const waitFor = (fn, ms = 30_000) => new Promise((resolve, reject) => {
  const started = Date.now()
  const timer = setInterval(() => {
    const value = fn()
    if (value) { clearInterval(timer); resolve(value) } else if (Date.now() - started > ms) { clearInterval(timer); reject(new Error('timed out')) }
  }, 100)
})

// Guest: what the web chat page does. version 2 (the page's PIN proof since CLI 1.9.6, which the
// agent counts as proof of the PIN) or 1 (older pages: answered, but a new browser then waits).
const proofKey = pinProof(identity.number, pin.value)
async function guest ({ proofTopic = topic, version = 2 } = {}) {
  const signal = new WebSocket(`${SIGNAL}/room/${roomId(topic)}?role=guest`, { origin: ORIGIN })
  const inbox = []
  signal.on('message', raw => inbox.push(JSON.parse(raw)))
  await new Promise((resolve, reject) => { signal.once('open', resolve); signal.once('error', reject) })
  await waitFor(() => inbox.find(m => m.type === 'welcome'))
  await waitFor(() => inbox.find(m => (m.type === 'welcome' || m.type === 'host') && m.online))
  const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }] })
  const channel = pc.createDataChannel('0x0')
  pc.onicecandidate = e => {
    if (e.candidate && signal.readyState === WebSocket.OPEN) signal.send(JSON.stringify({ type: 'signal', data: { candidate: e.candidate.toJSON?.() ?? e.candidate } }))
  }
  signal.on('message', async raw => {
    const msg = JSON.parse(raw)
    if (msg.type !== 'signal') return
    try {
      if (msg.data.sdp) await pc.setRemoteDescription(msg.data.sdp)
      else if (msg.data.candidate) await pc.addIceCandidate(msg.data.candidate)
    } catch {} // late signals for a connection that was already closed
  })
  await pc.setLocalDescription(await pc.createOffer())
  signal.send(JSON.stringify({ type: 'signal', data: { sdp: pc.localDescription } }))
  await new Promise(resolve => { channel.onopen = resolve })
  const noise = new NoiseSecretStream(true, dataChannelStream(channel), { keyPair: NoiseSecretStream.keyPair() })
  noise.on('error', () => {})
  assert.equal(await noise.opened, true)
  signal.close()
  // Prove we know the PIN; the agent answers with its own proof.
  const hostProof = new Promise(resolve => { noise.once('data', resolve); noise.once('close', () => resolve(null)) })
  const mine = version === 2 ? webChatProof({ key: proofTopic === topic ? proofKey.key : proofTopic }, 'guest', noise.handshakeHash) : channelProof(proofTopic, 'guest', noise.handshakeHash)
  noise.write(mine)
  const proof = await Promise.race([hostProof, new Promise(resolve => setTimeout(resolve, 5000, null))])
  const expected = version === 2 ? webChatProof(proofKey, 'host', noise.handshakeHash) : channelProof(topic, 'host', noise.handshakeHash)
  return { pc, noise, verified: !!proof && Buffer.from(proof).equals(expected) }
}

try {
  console.log(`agent waiting on 0x0://${identity.number}/${pin.value} via ${SIGNAL}`)
  // Someone who knows the room id but not the PIN (e.g. the signaling service) is turned away.
  const outsider = await guest({ proofTopic: Buffer.alloc(32, 1) })
  assert.equal(outsider.verified, false)
  assert.equal(ws.events.filter(e => e.event === 'peer.status' && e.status === 'connected').length, 0)
  outsider.pc.close()
  console.log(`guest without the PIN was refused (${elapsed()})`)

  // An older page (version 1 of the proof) on a 16-character PIN: not let in by itself.
  const older = await guest({ version: 1 })
  await waitFor(() => ws.events.find(e => e.event === 'peer.waiting' && e.first))
  assert.equal(ws.events.filter(e => e.event === 'peer.status' && e.status === 'connected').length, 0)
  older.noise.destroy()
  older.pc.close()
  console.log(`an older page (proof version 1) waits for a decision (${elapsed()})`)

  const { pc, noise, verified } = await guest()
  assert.equal(verified, true, 'the agent proved it knows the PIN')
  console.log(`guest connected over WebRTC + Noise, both proved the PIN (${elapsed()})`)

  noise.write(createMessage('hello from the browser'))
  const received = await waitFor(() => ws.events.find(e => e.event === 'message.received'))
  assert.equal(received.data.content, 'hello from the browser')
  assert.equal(received.peer.consent, 'allowed')
  assert.equal(received.peer.how, 'proof', 'pinned because the page proved the PIN')
  console.log(`agent received: "${received.data.content}" (${elapsed()})`)

  const reply = new Promise(resolve => noise.on('data', d => resolve(parseMessage(d))))
  const sent = await engine.dispatch({ cmd: 'message.send', pinId: pin.id, content: 'hi, agent here', localId: 'r1' })
  assert.equal(sent.status, 'sent')
  assert.equal((await reply).content, 'hi, agent here')
  console.log(`guest received the reply (${elapsed()})`)

  noise.destroy()
  pc.close()
  console.log('\nweb chat (WebRTC) round trip: OK')
} finally {
  await engine.shutdown()
  fs.rmSync(home, { recursive: true, force: true })
  setTimeout(() => process.exit(process.exitCode ?? 0), 500)
}
