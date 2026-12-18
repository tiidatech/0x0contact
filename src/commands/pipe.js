// stdioモード: エージェントがJSONパイプで0x0を操作する
// stdin: 1行1コマンド(JSON)
// stdout: 1行1イベント(JSON) — パーサブルJSON保証
// stderr: ログのみ

import { createInterface } from 'readline'
import { createSwarm, keepLooking } from '../core/swarm.js'
import { channelSecret } from '../core/channel.js'
import { pinProof } from '../core/pin-proof.js'
import { createMessage, parseMessage } from '../core/message.js'
import { createAckSender } from '../core/legacy-ack.js'
import { parsePushCapFrame } from '../core/push-cap.js'
import { parseNameFrame, writeName } from '../core/peer-name.js'
import { NO_UDP_TEXT } from '../core/network-check.js'
import { PEER_REFUSED, createPeerGate } from '../core/peer-gate.js'
import { scheduleAt } from '../core/expiry.js'
import * as identityStore from '../storage/identity.js'
import * as pinsStore from '../storage/pins.js'
import * as contactsStore from '../storage/contacts.js'
import * as queueStore from '../storage/queue.js'
import * as peerNames from '../storage/peer-names.js'
import * as pushCaps from '../storage/push-caps.js'
import { myName } from '../storage/profile.js'
import { openChatHistory } from './chat-history.js'
import { admitRequester, chatChannel, receiveMessage, unrefTimer } from './chat.js'

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
}

function log(msg) {
  process.stderr.write(msg + '\n')
}

export async function cmdPipe(theirNumber, pin) {
  const identity = identityStore.load()
  if (!identity) {
    emit({ type: 'error', code: 'NOT_INITIALIZED', message: 'run: 0x0 init' })
    process.exit(1)
  }

  const topic = channelSecret(theirNumber, pin)
  const swarm = createSwarm(topic, pinProof(theirNumber, pin))
  let activeConn = null
  const history = openChatHistory(identity, theirNumber, pin)
  const { localPin } = history
  let channelStopped = false
  let expiryTimer = null

  // What `c0x0 send` left for this contact while it was away goes out on connect and leaves the
  // queue when they ACK it, or once written to an older peer that never says hello (ADR 0010, as
  // the engine does). Each is told as `sent` with `queued: true` then.
  const sender = createAckSender({
    pending: () => localPin ? [] : queueStore.loadAll().filter(i => i.type === 'contact' && i.theirNumber === theirNumber && i.pin === pin),
    encode: item => createMessage(item.content, item.id),
    delivered: (item) => {
      queueStore.remove(item.id)
      history.append({ from: identity.number, content: item.content, isMine: true, timestamp: item.timestamp, localId: item.id })
      emit({ type: 'sent', content: item.content, timestamp: item.timestamp, queued: true })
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

  log(`// connecting to ${theirNumber}...`)

  const admit = createPeerGate({
    topic,
    onRefused: async () => {
      if (channelStopped) return
      await stopChannel()
      emit({ type: 'error', code: 'PEER_CHANGED', message: PEER_REFUSED })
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
    activeConn = conn

    // Their device is saved as a contact, as `c0x0 chat` does, so what it tells about itself is kept.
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
    // The name they gave themselves (ADR 0017): unchecked, only present when set.
    const claimed = () => {
      const name = channel && pubKeyHex ? peerNames.get(channel, pubKeyHex) : ''
      return name ? { claimed_name: name } : {}
    }

    // Once their device was let in: hello (delivery receipts; a phone shares its capability in
    // return, ADR 0011), then my name (ADR 0017), then anything queued.
    sender.attach(conn)
    writeName(conn, myName())
    emit({ type: 'connected', peer: theirNumber, ...claimed() })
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
          from: theirNumber,
          content: msg.type === 'message' ? msg.content : undefined,
          type: msg.type,
          filename: msg.filename,
          mimeType: msg.mimeType,
          isMine: false
        })

        emit(msg.type === 'message'
          ? {
              type: 'message',
              from: theirNumber,
              ...claimed(),
              content: msg.content,
              timestamp: Date.now()
            }
          : {
              type: 'file',
              from: theirNumber,
              ...claimed(),
              filename: msg.filename,
              mimeType: msg.mimeType,
              data: msg.data,
              timestamp: Date.now()
            })
      }
      // A message is ACKed once stored, and a resend of one already stored is only ACKed again.
      // Files are stored as they come, without a receipt (as in the engine).
      if (msg.type === 'message') {
        if (receiveMessage({ msg, conn, channel, store }) !== 'stored') return
      } else {
        store()
      }

      if (localPin?.expiry === 'once') await stopChannel({ revoke: true })
    })

    conn.on('close', () => {
      sender.detach(conn)
      // What was in flight on a closing duplicate goes out on the live connection.
      if (activeConn !== conn) {
        if (activeConn && !channelStopped) sender.flush(activeConn)
        return
      }
      activeConn = null
      emit({ type: 'disconnected', peer: theirNumber })
    })
  })

  swarm.network.settled.then((state) => {
    if (state === 'no_reply' && !channelStopped) emit({ type: 'error', code: 'NO_UDP', message: swarm.network.text })
  })

  // stdin からコマンドを受け取る
  const rl = createInterface({ input: process.stdin })

  rl.on('line', async (line) => {
    const trimmed = line.trim()
    if (!trimmed) return

    let cmd
    try { cmd = JSON.parse(trimmed) } catch {
      emit({ type: 'error', code: 'INVALID_JSON', message: 'stdin must be JSON' })
      return
    }

    switch (cmd.type) {
      case 'message': {
        if (!activeConn || (localPin && !pinsStore.isCurrentActive(localPin))) {
          if (localPin && !pinsStore.isCurrentActive(localPin)) await stopChannel({ revoke: true })
          emit({ type: 'error', code: 'PEER_OFFLINE', message: 'not connected' })
          return
        }
        activeConn.write(createMessage(cmd.content))

        history.append({ from: identity.number, content: cmd.content, isMine: true })

        emit({ type: 'sent', content: cmd.content, timestamp: Date.now() })
        break
      }

      case 'ping':
        emit({ type: 'pong', timestamp: Date.now() })
        break

      case 'disconnect':
        rl.close()
        break

      default:
        emit({ type: 'error', code: 'UNKNOWN_CMD', message: `unknown type: ${cmd.type}` })
    }
  })

  rl.on('close', async () => {
    await stopChannel()
    process.exit(0)
  })

  process.on('SIGINT', async () => {
    await stopChannel()
    process.exit(0)
  })
}
