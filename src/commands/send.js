import chalk from 'chalk'
import ora from 'ora'
import { createSwarm, keepLooking } from '../core/swarm.js'
import { channelSecret } from '../core/channel.js'
import { pinProof } from '../core/pin-proof.js'
import { createMessage } from '../core/message.js'
import { publicRelays } from '../core/relay-setting.js'
import { PEER_REFUSED, createPeerGate } from '../core/peer-gate.js'
import * as identityStore from '../storage/identity.js'
import * as queueStore from '../storage/queue.js'
import * as contactsStore from '../storage/contacts.js'
import * as pushCaps from '../storage/push-caps.js'
import { PUSH_CAP } from '../core/push-cap.js'
import { pushSendingEnabled, sendNotify } from '../core/push-notify.js'
import { openChatHistory } from './chat-history.js'

// How long to look for the peer before the message is queued. Public relays take longer: a phone
// that just came to the front answered after 13 s, and behind a slow proxy a relay takes up to 20 s.
const TTL = publicRelays() ? 45_000 : 10_000
const FLUSH_TIMEOUT = 3_000
// After a notify (docs/adr/0011), wait at least this long: the phone has to be opened first.
const WOKEN_TTL = 45_000

// The notification capability a contact at this address gave me while connected, or null.
// Only someone I talked to before can be woken: a first message wakes nobody.
function pushCapFor(theirNumber, pin) {
  if (!pushSendingEnabled()) return null
  const contact = contactsStore.loadAll().find(c => c.theirNumber === theirNumber && c.theirPin === pin)
  const channel = contact ? `contact:${contact.id}` : null
  return channel && pushCaps.get(channel) ? { cap: pushCaps.get(channel), entry: pushCaps.entry(channel) } : null
}

export async function cmdSend(theirNumber, pin, content) {
  const identity = identityStore.load()
  if (!identity) {
    console.log(chalk.gray('// not initialized. run: 0x0 init'))
    process.exit(1)
  }

  const spinner = ora({
    text: chalk.gray(`connecting to ${theirNumber}...`),
    color: 'white'
  }).start()

  const topic = channelSecret(theirNumber, pin)
  const swarm = createSwarm(topic, pinProof(theirNumber, pin))
  // Set on the first connection, so the offline timeout can no longer queue a
  // copy of a message that is already on its way (and a second peer gets nothing).
  let connected = false
  let refused = false
  // Another device than the known one answered (and got nothing). The message is neither sent
  // nor queued, so the caller knows exactly what happened.
  const admit = createPeerGate({
    topic,
    onRefused: async () => {
      if (connected) return
      connected = true
      spinner.stop()
      console.log(chalk.gray(`// not sent: ${PEER_REFUSED}`))
      console.log(chalk.gray('// check with them, then allow it in: 0x0 web'))
      await swarm.destroy()
      process.exit(1)
    }
  })

  keepLooking(swarm.join(topic, { server: false, client: true }), false, () => !connected)

  swarm.on('connection', async (conn, peerInfo) => {
    if (!admit(conn, peerInfo)) {
      refused = true
      return
    }
    if (connected) {
      conn.destroy()
      return
    }
    connected = true
    spinner.stop()

    // streamx write() takes no callback; end() and wait for 'finish' so the
    // message is flushed before the swarm is destroyed.
    conn.end(createMessage(content))
    await Promise.race([
      new Promise((resolve) => conn.once('finish', resolve)),
      new Promise((resolve) => setTimeout(resolve, FLUSH_TIMEOUT))
    ])

    openChatHistory(identity, theirNumber, pin).append({
      from: identity.number,
      content,
      isMine: true
    })

    console.log(chalk.gray('[sent]'))
    // データ送信後、接続が相手に届くのを少し待つ
    await new Promise((r) => setTimeout(r, 500))
    await swarm.destroy()
    process.exit(0)
  })

  // Not found after a few seconds: ask the relay to show a plain alert on the phone, once. The
  // message itself only ever goes directly; it is queued below if the phone does not come in time.
  let ttl = TTL
  const push = pushCapFor(theirNumber, pin)
  if (push) {
    setTimeout(() => {
      if (connected || refused) return
      if (sendNotify(push.cap, { preview: push.entry, text: content })) ttl = Math.max(ttl, WOKEN_TTL)
    }, PUSH_CAP.notifyDelayMs)
  }

  const giveUp = async () => {
    if (!connected && !refused) {
      spinner.stop()
      queueStore.append({ type: 'contact', theirNumber, pin, content })
      if (swarm.network.state() === 'no_reply') {
        for (const line of swarm.network.lines) console.log(chalk.gray(line))
        console.log(chalk.gray('// queued for delivery (TTL: 72h)'))
      } else {
        console.log(chalk.gray('// peer offline. queued for delivery (TTL: 72h)'))
      }
      console.log(chalk.gray('// 0x0 queue  — to see pending messages'))
      await swarm.destroy()
      process.exit(0)
    }
  }
  const started = Date.now()
  setTimeout(function check() {
    const left = started + ttl - Date.now()
    if (left > 0) setTimeout(check, left)
    else giveUp()
  }, TTL)
}
