import chalk from 'chalk'
import ora from 'ora'
import { createSwarm, leaveOwn } from '../core/swarm.js'
import { channelSecret } from '../core/channel.js'
import { pinProof } from '../core/pin-proof.js'
import { resolveRequesterRef } from '../core/contact-ref.js'
import { NO_UDP_LINES } from '../core/network-check.js'
import { parseMessage } from '../core/message.js'
import { writeName } from '../core/peer-name.js'
import { KEY_RE, queueReply, replySender } from '../core/lobby-replies.js'
import * as identityStore from '../storage/identity.js'
import * as pinsStore from '../storage/pins.js'
import * as messagesStore from '../storage/messages.js'
import * as queueStore from '../storage/queue.js'
import * as trustStore from '../storage/trust.js'
import * as receiverLock from '../storage/receiver-lock.js'
import { myName } from '../storage/profile.js'
import { admitRequester, unrefTimer } from './chat.js'
import { checkConnectFiles } from '../storage/connect-files.js'

const TTL = 30_000 // how long to wait for them to be connected before the reply stays queued
const MAX_CONTENT_CHARS = 65_536
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const gray = line => console.log(chalk.gray(line))

// Reply to a requester on a public PIN, which approves them. They stay on that PIN (ADR 0013, 3:
// no move to another one). The reply waits in the outbox until they are connected to this home:
// to this command, or to a running `c0x0 listen`, `mcp` or `web` that receives on this PIN and
// holds their connection (lobby-replies.js).
export async function cmdApprove(shortKey, message) {
  const identity = identityStore.load()
  if (!identity) {
    gray('// not initialized. run: c0x0 init')
    process.exit(1)
  }
  checkConnectFiles()
  if (!message || String(message).length > MAX_CONTENT_CHARS) {
    gray(!message ? '// not sent: the message is empty' : '// not sent: the message is longer than 65536 characters')
    process.exit(1)
  }

  // The one requester this key stands for, over all public PINs.
  const threads = pinsStore.getActive().filter(p => p.type === 'lobby')
    .flatMap(pin => messagesStore.listLobbyThreads(pin.value).map(t => ({ ...t, pin })))
  const found = resolveRequesterRef(threads, shortKey)

  if (found.status === 'ambiguous') {
    gray(`// ${found.matches.length} requests start with ${shortKey}. type more of the key:`)
    for (const t of found.matches) gray(`  ${t.pubKeyHex}  pin: ${t.pin.value}`)
    process.exit(1)
  }
  if (found.status !== 'one') {
    gray(`// request not found: ${shortKey}`)
    gray('// run "c0x0 requests" to see pending requests')
    process.exit(1)
  }

  const pin = found.thread.pin
  const topic = channelSecret(identity.number, pin.value)
  const channelId = topic.toString('hex')
  const shortPub = found.thread.pubKeyHex.slice(0, 16)

  // Their full key, from when they connected (the thread is named by its first 16 characters).
  let key = trustStore.requesters(channelId).map(r => r.key).find(k => KEY_RE.test(k) && found.matches(k)) ??
    messagesStore.list(pin.value, 1000, shortPub).map(m => m.pubKeyHex).find(k => KEY_RE.test(k ?? '') && found.matches(k)) ??
    null

  // Someone removed (denied in c0x0 web or by an agent) stays removed: a reply would let them in.
  const consent = trustStore.requesters(channelId).find(r => found.matches(r.key))?.consent
  if (consent === trustStore.CONSENT.denied) {
    gray(`// not sent: ${shortPub}… was removed`)
    process.exit(1)
  }

  // A receiver of this home that is on this PIN (receiver-lock.js) is where they connect: it sends
  // what is queued. Announcing here too, with the same key, would take the PIN's address away from
  // it when this command ends.
  const receiver = receiverLock.holder()
  const viaReceiver = receiverLock.serves(receiver, pin)
  if (viaReceiver && !key) {
    gray(`// not sent: ${shortPub}… is not connected. try again when they write again`)
    process.exit(1)
  }

  let item = null
  // Replying is what approves them; the reply is queued at once, so nothing is lost if this stops.
  const approve = (fullKey) => {
    key = fullKey
    trustStore.set(`${channelId}:${key}`, key, trustStore.CONSENT.allowed)
    item = queueReply(pin, key, String(message))
  }
  if (key) approve(key)

  const spinner = ora({ text: chalk.gray(`waiting for ${shortPub}… to connect`), color: 'white' }).start()
  const swarm = viaReceiver ? null : createSwarm(topic, pinProof(identity.number, pin.value), { own: true })
  swarm?.join(topic, { server: true, client: true })

  let delivered = false
  const done = async (lines, code) => {
    spinner.stop()
    for (const line of lines) gray(line)
    if (swarm) {
      await sleep(300) // their last frames
      // A receiver started meanwhile (approve takes no lock) announces this PIN with the same key:
      // leaving must not take the address away from it (swarm.js leaveOwn).
      await leaveOwn(swarm, () => pinsStore.isCurrentActive(pin) && receiverLock.serves(receiverLock.holder(), pin))
    }
    process.exit(code)
  }

  swarm?.on('connection', (conn) => {
    conn.on('error', () => {})
    const pubKeyHex = conn.remotePublicKey?.toString('hex') ?? null
    if (!pubKeyHex || !found.matches(pubKeyHex) || (key && pubKeyHex !== key)) return
    if (!admitRequester(topic, conn)) return
    if (!key) approve(pubKeyHex)
    const replies = replySender(pin, key, {
      setTimer: unrefTimer,
      onDelivered: (sent) => { if (sent.id === item.id) delivered = true }
    })
    replies.attach(conn)
    writeName(conn, myName())
    replies.flush(conn)
    conn.on('data', (data) => {
      const msg = parseMessage(data)
      if (msg?.type === 'hello') replies.onHello(conn, msg)
      else if (msg?.type === 'ack') replies.onAck(conn, msg)
    })
    conn.on('close', () => replies.detach(conn))
  })

  const deadline = Date.now() + TTL
  while (Date.now() < deadline) {
    // Delivered here, or by the receiver of this home that holds their connection.
    if (delivered || (item && !queueStore.loadAll().some(i => i.id === item.id))) {
      return done([`// approved: ${shortPub}…`, '[sent]'], 0)
    }
    await sleep(200)
  }

  const network = swarm?.network.state() === 'no_reply' ? NO_UDP_LINES : []
  if (!item) {
    // Never connected since their key was kept: there is nobody to queue it for yet.
    return done([...network, `// not sent: ${shortPub}… is not connected. try again when they write again`], 1)
  }
  return done([
    `// approved: ${shortPub}…`,
    ...network,
    '// not connected now. queued for delivery (TTL: 72h)',
    viaReceiver ? `// the c0x0 ${receiver.command ?? 'listen'} running here sends it when they connect` : '// it goes when they connect while c0x0 listen (or this command) runs here',
    '// c0x0 queue  — to see pending messages'
  ], 0)
}
