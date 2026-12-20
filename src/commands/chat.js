import readline from 'readline'
import chalk from 'chalk'
import ora from 'ora'
import { createSwarm, keepLooking, leaveOwn } from '../core/swarm.js'
import { channelSecret } from '../core/channel.js'
import { pinProof } from '../core/pin-proof.js'
import { createMessage, parseMessage } from '../core/message.js'
import { createAckSender, receiveFrame } from '../core/legacy-ack.js'
import { parsePushCapFrame } from '../core/push-cap.js'
import { deviceCode, parseNameFrame, writeName } from '../core/peer-name.js'
import { NO_UDP_LINES } from '../core/network-check.js'
import { PEER_REFUSED, PEER_UNPROVEN, createPeerGate } from '../core/peer-gate.js'
import { generatePin } from '../core/pin.js'
import { mayKeepFrom, roomForRequester } from '../core/public-pin-intake.js'
import { scheduleAt } from '../core/expiry.js'
import * as identityStore from '../storage/identity.js'
import * as pinsStore from '../storage/pins.js'
import * as contactsStore from '../storage/contacts.js'
import * as queueStore from '../storage/queue.js'
import * as peerNames from '../storage/peer-names.js'
import * as pushCaps from '../storage/push-caps.js'
import * as seenIds from '../storage/seen-legacy.js'
import * as trustStore from '../storage/trust.js'
import * as receiverLock from '../storage/receiver-lock.js'
import { myName } from '../storage/profile.js'
import { openChatHistory } from './chat-history.js'
import { printable } from '../core/terminal-text.js'
import { labelText } from '../core/label.js'
import { receivedEvent } from './listen-report.js'
import * as execPending from '../storage/exec-pending.js'
import { checkConnectFiles } from '../storage/connect-files.js'

export async function cmdChat(theirNumber, pin) {
  const identity = identityStore.load()
  if (!identity) {
    console.log(chalk.gray('// not initialized. run: c0x0 init'))
    process.exit(1)
  }
  checkConnectFiles()

  const history = openChatHistory(identity, theirNumber, pin)
  const { localPin } = history
  // On my own PIN, as `c0x0 pipe` there: not while a receiver of this home is on it, which would
  // lose the address when this chat ends (receiver-lock.js); otherwise this chat is the receiver.
  if (localPin) {
    let receiver = receiverLock.holder()
    if (!receiver) receiver = receiverLock.acquire({ command: 'chat', pins: [localPin.id] })
    if (receiverLock.serves(receiver, localPin)) {
      console.log(chalk.gray(`// ${receiverLock.receiverRunning(receiver)}`))
      process.exit(1)
    }
  } else if (theirNumber !== identity.number) {
    // Someone else's address, as `c0x0 pipe` there: not next to a receiver of this home that waits
    // for the contacts, which would join it with the same key.
    const receiver = receiverLock.holder()
    if (receiverLock.waitsForContacts(receiver)) {
      console.log(chalk.gray(`// ${receiverLock.contactReceiverRunning(receiver)}`))
      process.exit(1)
    }
  }
  const topic = channelSecret(theirNumber, pin)
  const swarm = createSwarm(topic, pinProof(theirNumber, pin))
  let activeConn = null
  let rl = null
  let channelStopped = false
  let expiryTimer = null
  let leaving = false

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
      console.log(chalk.gray(`[${time}]`) + chalk.gray(' you: ') + chalk.white(printable(item.content, { block: true })))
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
    await leave()
  }

  // On my own PIN a receiver of this home may have started meanwhile (one on another PIN only let
  // this one run): leaving must not take the address away from it (swarm.js leaveOwn).
  function leave() {
    if (!localPin) return swarm.destroy().catch(() => {})
    return leaveOwn(swarm, () => pinsStore.isCurrentActive(localPin) && receiverLock.serves(receiverLock.holder(), localPin))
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
    onRefused: async ({ first }) => {
      if (channelStopped || activeConn) return
      spinner.stop()
      console.log(chalk.gray(`// not connected: ${first ? PEER_UNPROVEN : PEER_REFUSED}`))
      console.log(chalk.gray(first ? '// check with them, then allow it: c0x0 web' : '// check with them, then allow it in: c0x0 web'))
      await stopChannel()
      process.exit(1)
    }
  })

  // Announced only on my own PIN. Someone else's address is only looked on (every 30 s): on a public
  // PIN a device announced there would be found by newcomers and taken for the owner.
  const own = !!localPin
  keepLooking(swarm.join(topic, { server: own, client: true }), own, () => !activeConn && !channelStopped)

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
    // Who wrote, as listen and read show it: the name they gave themselves only next to their
    // device's code. On my own PIN their number is unknown (theirNumber is mine).
    const code = pubKeyHex ? deviceCode(pubKeyHex) : ''
    const who = () => {
      const claimed = shownName && code ? `~${shownName} (${code})` : ''
      if (localPin) return claimed || code || 'them'
      return theirNumber.slice(0, 16) + '…' + (claimed ? ` ${claimed}` : '')
    }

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

      // Printed without the control characters a terminal would act on; stored as sent.
      const content = printable(msg.type === 'message' ? msg.content : `file: ${msg.filename || 'file'}`, { block: true })
      const store = () => {
        const time = new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })
        // readline の入力行をクリアして上書き表示
        if (rl) process.stdout.write('\r\x1b[K')
        console.log(
          chalk.gray(`[${time}]`) + ' ' +
          chalk.hex('#888888')(who() + ': ') +
          chalk.hex('#aaaaaa')(content)
        )

        // On my own PIN theirNumber is my own number: the other side is a device, kept as `peer`
        // as listen and pipe keep it (on a public PIN in the requester's own thread).
        history.append({
          from: localPin ? 'peer' : theirNumber,
          content: msg.type === 'message' ? msg.content : undefined,
          type: msg.type,
          filename: msg.filename,
          mimeType: msg.mimeType,
          isMine: false,
          ...(localPin?.type === 'lobby' && pubKeyHex ? { pubKeyHex: pubKeyHex.slice(0, 16) } : {})
        })
        // Kept for `listen --exec`, which runs its command for it later (exec-pending.js).
        execPending.add(receivedEvent({ localPin, address: `${theirNumber}/${pin}`, label: c?.label, name: shownName, pubKeyHex, msg }))
      }
      // A message is ACKed once stored, and a resend of one already stored is only ACKed again.
      // Files are stored as they come, without a receipt (as in the engine).
      // On a public PIN, only so much from someone I have not answered (public-pin-intake.js);
      // what is not kept (or could not be written) is not acknowledged.
      const keep = () => !(localPin?.type === 'lobby' && pubKeyHex) || mayKeepFrom({ pin: localPin, channelId: topic.toString('hex'), key: pubKeyHex })
      if (msg.type === 'message') {
        if (receiveMessage({ msg, conn, channel, store: () => { try { if (!keep()) return false; store() } catch { return false } } }) !== 'stored') return
      } else {
        try { if (!keep()) return; store() } catch { return }
      }

      if (localPin?.expiry === 'once') {
        await stopChannel({ revoke: true })
        return
      }
      if (rl) rl.prompt(true)
    })

    conn.on('close', () => {
      sender.detach(conn)
      activeConn = null
      if (leaving) return // :quit already said [disconnected]
      console.log()
      console.log(chalk.gray('[peer disconnected]'))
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
    // After :quit (or ctrl+d) the interface is closed; a prompt then would throw ERR_USE_AFTER_CLOSE.
    let closed = false
    const prompt = () => { if (!closed) r.prompt() }

    r.on('line', async (line) => {
      const input = line.trim()
      if (!input) { prompt(); return }

      if (input.startsWith(':')) {
        await handleCommand(input.slice(1).trim(), r)
        prompt()
        return
      }

      if (!activeConn) {
        console.log(chalk.gray('// not connected yet'))
        prompt()
        return
      }

      activeConn.write(createMessage(input))

      const time = new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })
      process.stdout.write('\x1b[1A\x1b[K')
      console.log(chalk.gray(`[${time}]`) + chalk.gray(' you: ') + chalk.white(input))

      history.append({ from: identity.number, content: input, isMine: true })

      prompt()
    })

    r.on('close', async () => {
      closed = true
      leaving = true
      console.log(chalk.gray('[disconnected]'))
      await leave()
      process.exit(0)
    })

    return r
  }

  async function handleCommand(cmd, r) {
    switch (cmd) {
      case 'help':
        // Only a PIN of my own can be rotated or shown.
        if (localPin) {
          console.log(chalk.gray(':pin rotate  — change pin and get new one'))
          console.log(chalk.gray(':pin info    — show current pin info'))
        }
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
        if (localPin) console.log(chalk.gray(`label: ${labelText(localPin.label) || '(none)'}`))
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
              console.log(prefix + chalk.white(printable(msg.content ?? `file: ${msg.filename || 'file'}`, { block: true })))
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
  // A newcomer past the number of people a public PIN keeps is turned away before anything is kept.
  // No proof is asked of strangers on a public PIN, but a false one is closed (swarm.js does).
  if (key && conn.proof !== 'bad' && roomForRequester(topic.toString('hex'), key)) {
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
