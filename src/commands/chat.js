import readline from 'readline'
import chalk from 'chalk'
import ora from 'ora'
import { createSwarm, keepLooking } from '../core/swarm.js'
import { channelSecret } from '../core/channel.js'
import { pinProof } from '../core/pin-proof.js'
import { createMessage, parseMessage } from '../core/message.js'
import { createAckSender, receiveFrame } from '../core/legacy-ack.js'
import { parsePushCapFrame } from '../core/push-cap.js'
import { deviceCode, parseNameFrame, writeName } from '../core/peer-name.js'
import { NO_UDP_LINES } from '../core/network-check.js'
import { PEER_REFUSED, createPeerGate } from '../core/peer-gate.js'
import { generatePin } from '../core/pin.js'
import { scheduleAt } from '../core/expiry.js'
import * as identityStore from '../storage/identity.js'
import * as pinsStore from '../storage/pins.js'
import * as contactsStore from '../storage/contacts.js'
import * as queueStore from '../storage/queue.js'
import * as peerNames from '../storage/peer-names.js'
import * as pushCaps from '../storage/push-caps.js'
import * as seenIds from '../storage/seen-legacy.js'
import * as trustStore from '../storage/trust.js'
import { myName } from '../storage/profile.js'
import { openChatHistory } from './chat-history.js'

export async function cmdChat(theirNumber, pin) {
  const identity = identityStore.load()
  if (!identity) {
    console.log(chalk.gray('// not initialized. run: 0x0 init'))
    process.exit(1)
  }

  const history = openChatHistory(identity, theirNumber, pin)
  const { localPin } = history
  const topic = channelSecret(theirNumber, pin)
  const swarm = createSwarm(topic, pinProof(theirNumber, pin))
  let activeConn = null
  let rl = null
  let channelStopped = false
  let expiryTimer = null

  // What `c0x0 send` left for this contact while it was away goes out on connect and leaves the
  // queue when they ACK it, or once written to an older peer that never says hello (ADR 0010, as
  // the engine does). It is shown as sent then.
  const sender = createAckSender({
    pending: () => localPin ? [] : queueStore.loadAll().filter(i => i.type === 'contact' && i.theirNumber === theirNumber && i.pin === pin),
    encode: item => createMessage(item.content, item.id),
    delivered: (item) => {
      queueStore.remove(item.id)
      history.append({ from: identity.number, content: item.content, isMine: true, timestamp: item.timestamp, localId: item.id })
      const time = new Date(item.timestamp).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })
      if (rl) process.stdout.write('\r\x1b[K')
      console.log(chalk.gray(`[${time}]`) + chalk.gray(' you: ') + chalk.white(item.content))
      if (rl) rl.prompt(true)
    },
    setTimer: unrefTimer
  })

  async function stopChannel({ revoke = false } = {}) {
    if (channelStopped) return
    channelStopped = true
    expiryTimer?.cancel()
    expiryTimer = null
    activeConn = null
    sender.close()
    if (revoke && localPin && pinsStore.isCurrentActive(localPin)) pinsStore.revoke(localPin.id)
    await swarm.destroy().catch(() => {})
  }

  if (localPin && Number.isFinite(localPin.expiresAt)) {
    expiryTimer = scheduleAt(localPin.expiresAt, () => stopChannel({ revoke: true }))
  }

  const spinner = ora({
    text: chalk.gray(`connecting to ${theirNumber}...`),
    color: 'white'
  }).start()

  const admit = createPeerGate({
    topic,
    onRefused: async () => {
      if (channelStopped || activeConn) return
      spinner.stop()
      console.log(chalk.gray(`// not connected: ${PEER_REFUSED}`))
      console.log(chalk.gray('// check with them, then allow it in: 0x0 web'))
      await stopChannel()
      process.exit(1)
    }
  })

  keepLooking(swarm.join(topic, { server: true, client: true }), true, () => !activeConn && !channelStopped)

  swarm.on('connection', (conn, peerInfo) => {
    if (channelStopped || (localPin && !pinsStore.isCurrentActive(localPin))) {
      conn.destroy?.()
      return
    }
    // On my own public PIN each requester is a chat of its own, with its own decision.
    if (!(localPin?.type === 'lobby' ? admitRequester(topic, conn) : admit(conn, peerInfo))) return
    if (activeConn) return // 既に接続済みなら無視
    activeConn = conn

    // 公開鍵で連絡先を自動識別・保存
    const pubKeyHex = conn.remotePublicKey?.toString('hex') ?? null
    let c = null
    if (pubKeyHex) {
      c = contactsStore.findByPublicKey(pubKeyHex)
      if (!c) {
        c = contactsStore.create({ theirNumber, theirPin: pin, peerPublicKey: pubKeyHex })
      } else if (!c.peerPublicKey) {
        contactsStore.updatePublicKey(c.id, pubKeyHex)
      }
    }
    const channel = chatChannel(localPin, theirNumber, pin, c, pubKeyHex)
    let shownName = channel && pubKeyHex ? peerNames.get(channel, pubKeyHex) : ''

    // Once their device was let in: hello (delivery receipts; a phone shares its capability in
    // return, ADR 0011), then my name (ADR 0017), then anything queued.
    sender.attach(conn)
    writeName(conn, myName())

    spinner.stop()
    printHeader(pin)
    sender.flush(conn)

    conn.on('data', async (data) => {
      if (channelStopped || (localPin && !pinsStore.isCurrentActive(localPin))) {
        await stopChannel({ revoke: true })
        return
      }
      const msg = parseMessage(data)
      if (!msg) return
      if (msg.type === 'hello') return sender.onHello(conn, msg)
      if (msg.type === 'ack') return void sender.onAck(conn, msg)
      if (msg.type === 'name') {
        if (!channel || !pubKeyHex) return
        peerNames.apply(channel, pubKeyHex, parseNameFrame(msg))
        const name = peerNames.get(channel, pubKeyHex)
        if (name === shownName) return
        shownName = name
        if (!name) return
        // The name they gave themselves: nothing checks it, so it comes with their device's code.
        if (rl) process.stdout.write('\r\x1b[K')
        console.log(chalk.gray(`// ~${name} (${deviceCode(pubKeyHex)})`))
        if (rl) rl.prompt(true)
        return
      }
      // A phone's capability to be woken later (ADR 0011); `c0x0 send` finds it by the contact.
      if (msg.type === 'push-cap') {
        if (channel && !channel.startsWith('lobby:')) pushCaps.apply(channel, parsePushCapFrame(msg))
        return
      }
      if (msg.type === 'message' && typeof msg.content !== 'string') return
      if (msg.type === 'file' && typeof msg.data !== 'string') return
      if (msg.type !== 'message' && msg.type !== 'file') return

      const content = msg.type === 'message' ? msg.content : `file: ${msg.filename || 'file'}`
      const store = () => {
        const time = new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })
        // readline の入力行をクリアして上書き表示
        if (rl) process.stdout.write('\r\x1b[K')
        console.log(
          chalk.gray(`[${time}]`) + ' ' +
          chalk.hex('#888888')(theirNumber.slice(0, 16) + '…' + (shownName ? ` ~${shownName}` : '') + ': ') +
          chalk.hex('#aaaaaa')(content)
        )

        history.append({
          from: theirNumber,
          content: msg.type === 'message' ? msg.content : undefined,
          type: msg.type,
          filename: msg.filename,
          mimeType: msg.mimeType,
          isMine: false
        })
      }
      // A message is ACKed once stored, and a resend of one already stored is only ACKed again.
      // Files are stored as they come, without a receipt (as in the engine).
      if (msg.type === 'message') {
        if (receiveMessage({ msg, conn, channel, store }) !== 'stored') return
      } else {
        store()
      }

      if (localPin?.expiry === 'once') {
        await stopChannel({ revoke: true })
        return
      }
      if (rl) rl.prompt(true)
    })

    conn.on('close', () => {
      sender.detach(conn)
      console.log()
      console.log(chalk.gray('[peer disconnected]'))
      activeConn = null
    })

    if (!rl) rl = startRepl()
  })

  // 3秒後もつながっていなければ待機状態でREPLを開始
  setTimeout(() => {
    if (!activeConn) {
      spinner.stop()
      console.log(chalk.gray('[waiting for peer...]'))
      printHeader(pin)
      if (!rl) rl = startRepl()
    }
  }, 3000)

  // By then the prompt is open (3 s): clear its line, say why nobody answers, and draw it again.
  swarm.network.settled.then((state) => {
    if (state !== 'no_reply' || activeConn || channelStopped) return
    if (rl) process.stdout.write('\r\x1b[K')
    for (const line of swarm.network.lines) console.log(chalk.gray(line))
    if (rl) rl.prompt(true)
  })

  function printHeader(p) {
    console.log()
    console.log(chalk.gray(`// pin: ${p} | type :help for commands`))
    console.log()
  }

  function startRepl() {
    const r = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      prompt: chalk.gray('> ')
    })

    r.prompt()

    r.on('line', async (line) => {
      const input = line.trim()
      if (!input) { r.prompt(); return }

      if (input.startsWith(':')) {
        await handleCommand(input.slice(1).trim(), r)
        r.prompt()
        return
      }

      if (!activeConn) {
        console.log(chalk.gray('// not connected yet'))
        r.prompt()
        return
      }

      activeConn.write(createMessage(input))

      const time = new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })
      process.stdout.write('\x1b[1A\x1b[K')
      console.log(chalk.gray(`[${time}]`) + chalk.gray(' you: ') + chalk.white(input))

      history.append({ from: identity.number, content: input, isMine: true })

      r.prompt()
    })

    r.on('close', async () => {
      console.log(chalk.gray('[disconnected]'))
      await swarm.destroy()
      process.exit(0)
    })

    return r
  }

  async function handleCommand(cmd, r) {
    switch (cmd) {
      case 'help':
        console.log(chalk.gray(':pin rotate  — change pin and get new one'))
        console.log(chalk.gray(':pin info    — show current pin info'))
        console.log(chalk.gray(':history     — show message history'))
        console.log(chalk.gray(':clear       — clear screen'))
        console.log(chalk.gray(':quit / :q   — disconnect and exit'))
        break

      case 'pin rotate':
        if (localPin) {
          const newValue = generatePin()
          queueStore.removeByPinId(localPin.id)
          pinsStore.rotate(localPin.id, newValue)
          await stopChannel()
          console.log(chalk.gray('rotating pin...'))
          console.log(chalk.gray('new pin: ') + chalk.hex('#aaaaaa')(newValue))
          console.log(chalk.gray('// share the new pin with your contact to continue'))
        } else {
          console.log(chalk.gray('// pin not found in your list'))
        }
        break

      case 'pin info':
        console.log(chalk.gray(`pin: ${pin}`))
        if (localPin) console.log(chalk.gray(`label: ${localPin.label || '(none)'}`))
        break

      case 'history':
        if (history.kept) {
          const msgs = history.list()
          if (msgs.length === 0) {
            console.log(chalk.gray('(no history)'))
          } else {
            for (const msg of msgs) {
              const t = new Date(msg.timestamp).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })
              const prefix = msg.isMine
                ? chalk.gray(`[${t}] you: `)
                : chalk.gray(`[${t}] them: `)
              console.log(prefix + chalk.white(msg.content))
            }
          }
        }
        break

      case 'clear':
        process.stdout.write('\x1b[2J\x1b[0f')
        break

      case 'quit':
      case 'q':
        r.close()
        break

      default:
        console.log(chalk.gray(`// unknown command: :${cmd}`))
    }
  }
}

// The chat a connection belongs to, keyed as in the web UI and MCP engine (src/web/api.js), so
// they all share the names and capabilities devices send: one of my own PINs (a public one has a
// chat per requester), else the saved contact with this address.
export function chatChannel(localPin, theirNumber, pin, connContact, key) {
  if (localPin) {
    if (localPin.type !== 'lobby') return `pin:${localPin.id}:${localPin.valueHash}`
    return key ? `lobby:${localPin.id}:${localPin.valueHash}:${key.slice(0, 16)}` : null
  }
  const contact = contactsStore.loadAll().find(x => x.theirNumber === theirNumber && x.theirPin === pin) ?? connContact
  return contact ? `contact:${contact.id}` : null
}

// A requester on my own public PIN: its own channel (`<topic>:<key>`), unknown until the user
// decides, as in the engine (src/web/api.js). False, and closed before anything is written to it
// or read from it, when it was denied there (or the trust store cannot be read).
export function admitRequester(topic, conn) {
  conn.on('error', () => {})
  const key = conn.remotePublicKey?.toString('hex')
  let consent = null
  if (key) {
    try {
      consent = trustStore.check(`${topic.toString('hex')}:${key}`, key, trustStore.CONSENT.unknown).consent
    } catch {} // an unreadable trust store trusts nobody
  }
  if (!consent || consent === trustStore.CONSENT.denied) {
    conn.destroy?.()
    return false
  }
  conn.sendProof?.()
  return true
}

// One incoming `message` frame, as the engine takes it (ADR 0010): stored, then ACKed by its id;
// a resend of an id already stored on this chat is ACKed again and not stored twice. Without a
// chat key nothing is remembered, so it is stored and ACKed. Returns receiveFrame's result.
const NO_SEEN = { has: () => false, add() {} }
export function receiveMessage({ msg, conn, channel, store }) {
  return receiveFrame({ msg, conn, seen: channel ? seenIds : NO_SEEN, channel, store })
}

export function unrefTimer(fn, ms) {
  const timer = setTimeout(fn, ms)
  timer.unref?.()
  return timer
}
