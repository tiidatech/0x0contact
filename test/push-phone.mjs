/**
 * Test helper, run as its own process (so HOME is a throwaway one): a phone that opted in to
 * notifications, built from the CLI's own swarm code, so it connects the usual way or over
 * public relays (ZX0_PUBLIC_RELAYS) exactly as the CLI does. It listens on <number> <pin>, says
 * hello, sends <cap> in a push-cap frame once the other side said hello (as the app does), ACKs
 * messages and prints every message it gets as a line of JSON. Usage: node push-phone.mjs <number> <pin> <cap>
 */
import { createSwarm } from '../src/core/swarm.js'
import { channelSecret } from '../src/core/channel.js'
import { pinProof } from '../src/core/pin-proof.js'
import { createAck, createHello } from '../src/core/legacy-ack.js'
import { createPushCapFrame } from '../src/core/push-cap.js'

const [number, pin, cap] = process.argv.slice(2)
const topic = channelSecret(number, pin)
const swarm = createSwarm(topic, pinProof(number, pin), { own: true })
swarm.on('connection', conn => {
  conn.on('error', () => {})
  conn.sendProof?.()
  conn.write(createHello())
  let shared = false
  conn.on('data', data => {
    let frame
    try { frame = JSON.parse(data.toString()) } catch { return }
    if (frame?.type === 'hello' && !shared) {
      shared = true
      conn.write(createPushCapFrame(cap))
      return
    }
    if (frame?.type !== 'message') return
    process.stdout.write(JSON.stringify({ content: frame.content }) + '\n')
    if (frame.id) conn.write(createAck(frame.id))
  })
})
swarm.join(topic, { server: true, client: false })
process.stdout.write('{"ready":true}\n')
process.on('SIGTERM', async () => { await swarm.destroy().catch(() => {}); process.exit(0) })
