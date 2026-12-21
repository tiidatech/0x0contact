// stdioモード: エージェントがJSONパイプで0x0を操作する
// stdin: 1行1コマンド(JSON)
// stdout: 1行1イベント(JSON) — パーサブルJSON保証
// stderr: ログのみ

import { createSwarm, keepLooking, leaveOwn } from '../core/swarm.js'
import { channelSecret } from '../core/channel.js'
import { pinProof } from '../core/pin-proof.js'
import { createMessage, parseMessage } from '../core/message.js'
import { createAckSender } from '../core/legacy-ack.js'
import { parsePushCapFrame } from '../core/push-cap.js'
import { deviceCode, parseNameFrame, writeName } from '../core/peer-name.js'
import { NO_UDP_TEXT } from '../core/network-check.js'
import { PEER_REFUSED, PEER_UNPROVEN, admitPeer, createPeerGate } from '../core/peer-gate.js'
import { NUMBER_RE, PIN_RE } from '../core/uri.js'
import { scheduleAt } from '../core/expiry.js'
import { queueReply, replySender } from '../core/lobby-replies.js'
import * as identityStore from '../storage/identity.js'
import * as pinsStore from '../storage/pins.js'
import * as contactsStore from '../storage/contacts.js'
import * as queueStore from '../storage/queue.js'
import * as peerNames from '../storage/peer-names.js'
import * as pushCaps from '../storage/push-caps.js'
import * as receiverLock from '../storage/receiver-lock.js'
import * as trustStore from '../storage/trust.js'
import { myName } from '../storage/profile.js'
import { openChatHistory } from './chat-history.js'
import { mayKeepFrom } from '../core/public-pin-intake.js'
import { admitRequester, chatChannel, receiveMessage, unrefTimer } from './chat.js'
import { jsonLine, receivedEvent } from './listen-report.js'
import * as execPending from '../storage/exec-pending.js'
import { checkConnectFiles } from '../storage/connect-files.js'

const MAX_CONTENT_CHARS = 65_536 // as `c0x0 send` and the engine take
// A connection their side closes this soon, before saying anything, was turned away there.
const TURNED_AWAY_MS = 3_000
// When stdin ends, how long what was written may take to be confirmed before the pipe ends.
const END_WAIT_MS = 5_000
export const INVALID_ADDRESS = { type: 'error', code: 'INVALID_ADDRESS', message: 'not an address: use a link, or <number> <pin>' }

function emit(obj) {
  process.stdout.write(jsonLine(obj))
}

function log(msg) {
  process.stderr.write(msg + '\n')
}

export async function cmdPipe(theirNumber, pin) {
  // A reader of stdout that went away (EPIPE) ends the pipe quietly.
  process.stdout.on('error', () => process.exit(0))
  process.stderr.on('error', () => {})
  const identity = identityStore.load()
  if (!identity) {
    emit({ type: 'error', code: 'NOT_INITIALIZED', message: 'run: c0x0 init' })
    process.exit(1)
  }
  if (!NUMBER_RE.test(theirNumber) || !PIN_RE.test(pin)) {
    emit(INVALID_ADDRESS)
    process.exit(1)
  }
  checkConnectFiles() // a damaged one: one // line on stderr (bin/c0x0.js), exit 1

  const topic = channelSecret(theirNumber, pin)
  const channelId = topic.toString('hex')
  const history = openChatHistory(identity, theirNumber, pin)
  const { localPin } = history
  const isPublic = localPin?.type === 'lobby'

  // On my own PIN this pipe announces it, with the key every process of this home uses there: a
  // receiver already on it (listen, mcp, web) would lose the address when the pipe ends, and one
  // started later would lose it the same way. So it is refused while one runs, and holds the lock
  // itself otherwise (receiver-lock.js).
  if (localPin) {
    let receiver = receiverLock.holder()
    if (!receiver) receiver = receiverLock.acquire({ command: 'pipe', pins: [localPin.id] })
    if (receiverLock.serves(receiver, localPin)) {
      emit({ type: 'error', code: 'RECEIVER_RUNNING', message: receiverLock.receiverRunning(receiver).replace(/^\/\/ /, '') })
      process.exit(1)
    }
  } else if (theirNumber !== identity.number) {
    // Someone else's address: a receiver of this home that waits for the contacts would join it
    // with the same key, and their device would keep switching between the two.
    const receiver = receiverLock.holder()
    if (receiverLock.waitsForContacts(receiver)) {
      emit({ type: 'error', code: 'RECEIVER_RUNNING', message: receiverLock.contactReceiverRunning(receiver) })
      process.exit(1)
    }
  }

  const swarm = createSwarm(topic, pinProof(theirNumber, pin))
  let activeConn = null
  let channelStopped = false
  let expiryTimer = null

  // Every message goes through the outbox (queue.jsonl) and is told as `sent` once their side
  // confirmed it (ADR 0010), or once written to an older peer that never says hello. One not
  // confirmed when the connection closes stays queued (told as `queued`) and goes again, with the
  // same id, on the next connection, or later from `c0x0 send` / `queue --send`. What `c0x0 send`
  // left for this contact before goes out on connect too, told with `queued: true`.
  const mine = new Set() // ids of the messages this pipe was given
  const toldQueued = new Set()
  const inQueue = id => queueStore.loadAll().some(i => i.id === id)
  const sentEvent = (item, extra = {}) => ({ type: 'sent', ...extra, content: item.content, timestamp: item.timestamp, ...(mine.has(item.id) ? {} : { queued: true }) })
  const matchesQueue = localPin
    ? i => i.type === 'pin' && i.pinId === localPin.id && i.pinValueHash === localPin.valueHash && !i.peer
    : i => i.type === 'contact' && i.theirNumber === theirNumber && i.pin === pin
  const sender = createAckSender({
    pending: () => isPublic ? [] : queueStore.loadAll().filter(matchesQueue),
    encode: item => createMessage(item.content, item.id),
    delivered: (item) => {
      // Kept once: another process of this home may have delivered it too.
      if (queueStore.remove(item.id)) history.append({ from: identity.number, content: item.content, isMine: true, timestamp: item.timestamp, localId: item.id })
      emit(sentEvent(item))
    },
    setTimer: unrefTimer
  })
  // On my own public PIN each requester has an outbox of its own (lobby-replies.js); a message
  // says which one with `to`, their device code.
  const requesters = new Map() // device code → { key, conn, replies }

  // Messages of this pipe still waiting for their side's receipt: told once as `queued`.
  function tellUnconfirmed() {
    for (const item of queueStore.loadAll()) {
      if (!mine.has(item.id) || toldQueued.has(item.id)) continue
      toldQueued.add(item.id)
      emit({ type: 'queued', content: item.content, timestamp: item.timestamp, ...(item.peer ? { to: deviceCode(item.peer) } : {}), message: 'not confirmed by their side yet: it stays queued and goes again when they are connected (c0x0 queue)' })
    }
  }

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

  log(`// connecting to ${theirNumber}...`)

  // On my own direct PIN the pipe waits as `c0x0 listen` does: a device other than the one the PIN
  // belongs to is turned away, told about once, and the pipe goes on waiting. Only on someone
  // else's address does a changed device end it (below).
  const turnedAway = new Set()
  const admitOwn = (conn, peerInfo) => {
    const { peer, rejected, first } = admitPeer({ channelId, conn, peerInfo })
    if (rejected && !turnedAway.has(rejected)) {
      if (turnedAway.size >= 1000) turnedAway.clear() // told again rather than kept for ever
      turnedAway.add(rejected)
      emit({ type: 'peer_waiting', device: deviceCode(rejected), ...(first ? { first_contact: true } : {}), message: first
        ? 'a device that did not prove it knows the PIN is waiting (it may be an older 0x0). check with them; to let it in, end this pipe and run: c0x0 web'
        : 'another device is waiting. check with them; to let it in, end this pipe and run: c0x0 web' })
    }
    return !!peer
  }
  // The connections let in. Hyperswarm can open a second one to the same device and close either:
  // the pipe stays connected while one is left.
  const live = new Set()
  let toldTurnedAway = false

  const admit = createPeerGate({
    topic,
    onRefused: async ({ first }) => {
      if (channelStopped) return
      await stopChannel()
      emit({ type: 'error', code: 'PEER_CHANGED', message: first ? `${PEER_UNPROVEN}. check with them, then allow it: c0x0 web` : PEER_REFUSED })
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
    const admitted = localPin?.type === 'lobby'
      ? admitRequester(topic, conn)
      : localPin ? admitOwn(conn, peerInfo) : admit(conn, peerInfo)
    if (!admitted) return
    const keyOf = other => other.remotePublicKey?.toString('hex') ?? null
    const pubKeyHex = keyOf(conn)
    const again = [...live].some(other => keyOf(other) === pubKeyHex)
    activeConn = conn
    live.add(conn)
    const openedAt = Date.now()
    let heard = false

    // Their device is saved as a contact, as `c0x0 chat` does, so what it tells about itself is kept.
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
    // On my own PIN the other side is known by its device's code: the number there is mine.
    const peer = localPin ? (deviceCode(pubKeyHex) || 'unknown') : theirNumber
    const device = pubKeyHex ? { device: deviceCode(pubKeyHex) } : {}
    // The name they gave themselves (ADR 0017): unchecked, only present when set.
    const claimed = () => {
      const name = channel && pubKeyHex ? peerNames.get(channel, pubKeyHex) : ''
      return name ? { claimed_name: name } : {}
    }

    // Once their device was let in: hello (delivery receipts; a phone shares its capability in
    // return, ADR 0011), then my name (ADR 0017), then anything queued.
    let replies = null
    if (isPublic && pubKeyHex) {
      replies = replySender(localPin, pubKeyHex, {
        setTimer: unrefTimer,
        onDelivered: item => emit(sentEvent(item, { to: peer }))
      })
      requesters.get(peer)?.replies.close()
      requesters.set(peer, { key: pubKeyHex, conn, replies })
      replies.attach(conn)
    } else {
      sender.attach(conn)
    }
    writeName(conn, myName())
    if (!again) emit({ type: 'connected', peer, ...device, ...claimed() })
    if (replies) replies.flush(conn)
    else sender.flush(conn)

    conn.on('data', async (data) => {
      heard = true
      if (channelStopped || (localPin && !pinsStore.isCurrentActive(localPin))) {
        await stopChannel({ revoke: true })
        return
      }
      const msg = parseMessage(data)
      if (!msg) return
      if (msg.type === 'hello') return (replies ?? sender).onHello(conn, msg)
      if (msg.type === 'ack') return void (replies ?? sender).onAck(conn, msg)
      if (msg.type === 'name') {
        if (channel && pubKeyHex) peerNames.apply(channel, pubKeyHex, parseNameFrame(msg))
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

      const store = () => {
        history.append({
          from: localPin ? 'peer' : theirNumber,
          content: msg.type === 'message' ? msg.content : undefined,
          type: msg.type,
          filename: msg.filename,
          mimeType: msg.mimeType,
          isMine: false,
          // On my public PIN, in the requester's own thread (named by the first 16 of their key).
          ...(isPublic && pubKeyHex ? { pubKeyHex: pubKeyHex.slice(0, 16) } : {})
        })
        // Kept for `listen --exec`, which runs its command for it later (exec-pending.js).
        execPending.add(receivedEvent({ localPin, address: `${theirNumber}/${pin}`, label: c?.label, name: claimed().claimed_name, pubKeyHex, msg }))

        emit(msg.type === 'message'
          ? {
              type: 'message',
              from: peer,
              ...device,
              ...claimed(),
              content: msg.content,
              timestamp: Date.now()
            }
          : {
              type: 'file',
              from: peer,
              ...device,
              ...claimed(),
              filename: msg.filename,
              mimeType: msg.mimeType,
              data: msg.data,
              timestamp: Date.now()
            })
      }
      // A message is ACKed once stored, and a resend of one already stored is only ACKed again.
      // Files are stored as they come, without a receipt (as in the engine).
      // On a public PIN, only so much from someone I have not answered (public-pin-intake.js);
      // what is not kept (or could not be written) is not acknowledged.
      const keep = () => !(isPublic && pubKeyHex) || mayKeepFrom({ pin: localPin, channelId: topic.toString('hex'), key: pubKeyHex })
      if (msg.type === 'message') {
        if (receiveMessage({ msg, conn, channel, store: () => { try { if (!keep()) return false; store() } catch { return false } } }) !== 'stored') return
      } else {
        try { if (!keep()) return; store() } catch { return }
      }

      if (localPin?.expiry === 'once') await stopChannel({ revoke: true })
    })

    conn.on('close', () => {
      sender.detach(conn)
      replies?.detach(conn)
      live.delete(conn)
      if (activeConn === conn) activeConn = [...live].at(-1) ?? null
      const other = [...live].find(o => keyOf(o) === pubKeyHex)
      if (replies && requesters.get(peer)?.conn === conn) {
        if (other) requesters.set(peer, { ...requesters.get(peer), conn: other })
        else requesters.delete(peer)
      }
      // What was in flight on a closing duplicate goes out on the live connection.
      if (!channelStopped) {
        if (replies && other) replies.flush(other)
        else if (!isPublic && activeConn) sender.flush(activeConn)
      }
      if (other) return
      emit({ type: 'disconnected', peer })
      if (!channelStopped) tellUnconfirmed()
      if (heard) toldTurnedAway = false
      // Their side let nothing through: said once, until a connection gets through again.
      else if (!channelStopped && !toldTurnedAway && Date.now() - openedAt < TURNED_AWAY_MS) {
        toldTurnedAway = true
        emit({ type: 'error', code: 'NOT_LET_IN', message: 'their side closed the connection at once: their device may not have let this one in' })
      }
    })
  })

  // Closed by their side before it said anything, not even its proof of the PIN: it did not let
  // this device in (or is an older version that turned it away at once).
  swarm.on('closed-before-proof', () => {
    if (channelStopped || activeConn || toldTurnedAway) return
    toldTurnedAway = true
    emit({ type: 'error', code: 'NOT_LET_IN', message: 'their side closed the connection at once: their device may not have let this one in' })
  })

  swarm.network.settled.then((state) => {
    if (state === 'no_reply' && !channelStopped) emit({ type: 'error', code: 'NO_UDP', message: swarm.network.text })
  })

  // stdin からコマンドを受け取る: one JSON object a line, split on \n only (a \r before it is
  // trimmed). readline would also end a line at U+2028/U+2029, which JSON allows inside a string.
  let ended = false
  let pending = ''
  let chain = Promise.resolve()

  async function onLine(line) {
    if (ended) return
    const trimmed = line.trim()
    if (!trimmed) return

    let cmd
    try { cmd = JSON.parse(trimmed) } catch {
      emit({ type: 'error', code: 'INVALID_JSON', message: 'stdin must be JSON' })
      return
    }
    if (!cmd || typeof cmd !== 'object' || Array.isArray(cmd)) {
      emit({ type: 'error', code: 'UNKNOWN_CMD', message: 'each line must be a JSON object with a type' })
      return
    }

    switch (cmd.type) {
      case 'message': {
        // As `c0x0 send` takes it: text, not blank, up to 65536 characters. The other side drops
        // anything else, so it is never told as sent.
        const content = cmd.content
        if (typeof content !== 'string' || !content.trim() || content.length > MAX_CONTENT_CHARS) {
          emit({ type: 'error', code: 'INVALID_MESSAGE', message: 'content must be text, not empty, up to 65536 characters' })
          return
        }
        if (localPin && !pinsStore.isCurrentActive(localPin)) {
          await stopChannel({ revoke: true })
          emit({ type: 'error', code: 'PEER_OFFLINE', message: 'not connected' })
          return
        }
        // On my public PIN everyone who writes is someone else: a reply names whom it is for.
        if (isPublic) {
          if (typeof cmd.to !== 'string' || !cmd.to) {
            emit({ type: 'error', code: 'INVALID_MESSAGE', message: 'on a public PIN, say whom it is for: "to": "<device>", as in their messages\' "from"' })
            return
          }
          const requester = requesters.get(cmd.to)
          if (!requester) {
            emit({ type: 'error', code: 'PEER_OFFLINE', message: `not connected: ${cmd.to}` })
            return
          }
          // Replying is what approves them, as `c0x0 approve` does.
          trustStore.set(`${channelId}:${requester.key}`, requester.key, trustStore.CONSENT.allowed)
          mine.add(queueReply(localPin, requester.key, content).id)
          requester.replies.flush(requester.conn)
          break
        }
        if (!activeConn) {
          emit({ type: 'error', code: 'PEER_OFFLINE', message: 'not connected' })
          return
        }
        mine.add(queueStore.append(localPin
          ? { type: 'pin', pinId: localPin.id, pinValueHash: localPin.valueHash, content }
          : { type: 'contact', theirNumber, pin, content }).id)
        sender.flush(activeConn)
        break
      }

      case 'ping':
        emit({ type: 'pong', timestamp: Date.now() })
        break

      case 'disconnect':
        await end()
        break

      default:
        emit({ type: 'error', code: 'UNKNOWN_CMD', message: `unknown type: ${cmd.type}` })
    }
  }

  // What was written and not confirmed yet gets a few seconds while they are connected; anything
  // left stays queued and is told so.
  async function end() {
    if (ended) return
    ended = true
    const deadline = Date.now() + END_WAIT_MS
    while (live.size && Date.now() < deadline && [...mine].some(inQueue)) await new Promise(resolve => setTimeout(resolve, 100))
    tellUnconfirmed()
    await stopChannel()
    process.exit(0)
  }

  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    pending += chunk
    const lines = pending.split('\n')
    pending = lines.pop()
    // One line that fails does not stop the ones after it.
    for (const line of lines) chain = chain.then(() => onLine(line)).catch(() => {})
  })
  process.stdin.on('end', () => {
    const last = pending
    pending = ''
    chain = chain.then(() => onLine(last)).catch(() => {}).then(end)
  })
  process.stdin.on('error', () => { chain = chain.then(end) })

  const stop = async () => {
    await stopChannel()
    process.exit(0)
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  process.on('SIGHUP', stop)
}
