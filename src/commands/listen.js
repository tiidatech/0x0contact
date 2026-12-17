import chalk from 'chalk'
import { openChannel } from '../core/swarm.js'
import { channelSecret } from '../core/channel.js'
import { pinProof } from '../core/pin-proof.js'
import { parseMessage } from '../core/message.js'
import { NO_UDP_LINES } from '../core/network-check.js'
import { admitPeer } from '../core/peer-gate.js'
import { scheduleAt } from '../core/expiry.js'
import * as identityStore from '../storage/identity.js'
import * as pinsStore from '../storage/pins.js'
import * as messagesStore from '../storage/messages.js'
import * as contactsStore from '../storage/contacts.js'

export async function cmdListen({ pin: pinFilter } = {}) {
  const identity = identityStore.load()
  if (!identity) {
    console.log(chalk.gray('// not initialized. run: 0x0 init'))
    process.exit(1)
  }

  const pins = pinFilter
    ? [pinsStore.findByValue(pinFilter)].filter(Boolean)
    : pinsStore.getActive()

  if (pins.length === 0) {
    console.log(chalk.gray('// no active pins'))
    process.exit(0)
  }

  console.log(chalk.gray(`// listening on ${pins.length} pin(s)...`))
  console.log(chalk.gray('// ctrl+c to stop'))
  console.log()

  const stopPinListeners = []
  let network = null // every PIN is on the same network, so the first one speaks for all

  for (const pin of pins) {
    const topic = channelSecret(identity.number, pin.value)
    let swarm = null
    let stopped = false
    let expiryTimer = null

    const stop = async ({ revoke = false } = {}) => {
      if (stopped) return
      stopped = true
      expiryTimer?.cancel()
      expiryTimer = null
      if (revoke && pinsStore.isCurrentActive(pin)) pinsStore.revoke(pin.id)
      await swarm?.destroy().catch(() => {})
    }
    stopPinListeners.push(stop)

    if (Number.isFinite(pin.expiresAt)) {
      expiryTimer = scheduleAt(pin.expiresAt, () => stop({ revoke: true }))
    }

    const turnedAway = new Set()
    const onConnection = (conn, peerInfo) => {
      if (stopped || !pinsStore.isCurrentActive(pin)) {
        conn.destroy?.()
        return
      }
      conn.on('error', () => {})
      // A public PIN takes every requester, each in a thread of its own; any other PIN belongs
      // to the first device that used it (ADR 0012).
      if (pin.type !== 'lobby') {
        const { peer, rejected } = admitPeer({ channelId: topic.toString('hex'), conn, peerInfo })
        if (rejected && !turnedAway.has(rejected)) {
          turnedAway.add(rejected)
          console.log(chalk.gray(`// [${pin.label || pin.value}] another device is waiting. check with them, then allow it in: 0x0 web`))
        }
        if (!peer) return
      }

      // 公開鍵で連絡先を自動識別・保存（送信者番号は不明なので 'unknown'）
      const pubKeyHex = conn.remotePublicKey?.toString('hex') ?? null
      if (pubKeyHex) {
        let c = contactsStore.findByPublicKey(pubKeyHex)
        if (!c) {
          c = contactsStore.create({ theirNumber: 'unknown', theirPin: pin.value, peerPublicKey: pubKeyHex })
        } else if (!c.peerPublicKey) {
          contactsStore.updatePublicKey(c.id, pubKeyHex)
        }
      }

      conn.on('data', async (data) => {
        if (stopped || !pinsStore.isCurrentActive(pin)) {
          await stop({ revoke: true })
          return
        }
        const msg = parseMessage(data)
        if (!msg) return
        if (msg.type === 'message' && typeof msg.content !== 'string') return
        if (msg.type === 'file' && typeof msg.data !== 'string') return
        if (msg.type !== 'message' && msg.type !== 'file') return

        const isLobby = pin.type === 'lobby'
        messagesStore.append(pin.value, {
          from: 'peer', content: msg.type === 'message' ? msg.content : undefined,
          type: msg.type, filename: msg.filename, mimeType: msg.mimeType, isMine: false,
          pubKeyHex: isLobby ? (pubKeyHex || null) : null
        })

        const time = new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })
        const label = pin.label ? `[${pin.label}]` : `[${pin.value}]`
        const display = msg.type === 'message' ? msg.content : `file: ${msg.filename || 'file'}`
        console.log(chalk.gray(`[${time}] ${label} `) + chalk.hex('#aaaaaa')(display))

        if (pin.expiry === 'once') await stop({ revoke: true })
      })
    }
    swarm = openChannel(topic, pinProof(identity.number, pin.value), onConnection)
    swarm.join(topic, { server: true, client: true })
    network ??= swarm.network
  }

  network.onRecovered(() => console.log(chalk.gray('// network reached. listening')))
  network.settled.then((state) => {
    if (state === 'no_reply') for (const line of NO_UDP_LINES) console.log(chalk.gray(line))
  })

  process.on('SIGINT', async () => {
    console.log()
    console.log(chalk.gray('// stopping...'))
    for (const stop of stopPinListeners) await stop()
    process.exit(0)
  })
}
