// stdioモード: エージェントがJSONパイプで0x0を操作する
// stdin: 1行1コマンド(JSON)
// stdout: 1行1イベント(JSON) — パーサブルJSON保証
// stderr: ログのみ

import { createInterface } from 'readline'
import { createSwarm, keepLooking } from '../core/swarm.js'
import { channelSecret } from '../core/channel.js'
import { pinProof } from '../core/pin-proof.js'
import { createMessage, parseMessage } from '../core/message.js'
import { NO_UDP_TEXT } from '../core/network-check.js'
import { PEER_REFUSED, createPeerGate } from '../core/peer-gate.js'
import { scheduleAt } from '../core/expiry.js'
import * as identityStore from '../storage/identity.js'
import * as pinsStore from '../storage/pins.js'
import { openChatHistory } from './chat-history.js'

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

  async function stopChannel({ revoke = false } = {}) {
    if (channelStopped) return
    channelStopped = true
    expiryTimer?.cancel()
    expiryTimer = null
    activeConn = null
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
    if (!admit(conn, peerInfo)) return
    activeConn = conn
    emit({ type: 'connected', peer: theirNumber })

    conn.on('data', async (data) => {
      if (channelStopped || (localPin && !pinsStore.isCurrentActive(localPin))) {
        await stopChannel({ revoke: true })
        return
      }
      const msg = parseMessage(data)
      if (!msg) return
      if (msg.type === 'message' && typeof msg.content !== 'string') return
      if (msg.type === 'file' && typeof msg.data !== 'string') return
      if (msg.type !== 'message' && msg.type !== 'file') return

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
            content: msg.content,
            timestamp: Date.now()
          }
        : {
            type: 'file',
            from: theirNumber,
            filename: msg.filename,
            mimeType: msg.mimeType,
            data: msg.data,
            timestamp: Date.now()
          })

      if (localPin?.expiry === 'once') await stopChannel({ revoke: true })
    })

    conn.on('close', () => {
      if (activeConn !== conn) return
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
