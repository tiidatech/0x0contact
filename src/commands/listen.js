import chalk from 'chalk'
import { openChannel } from '../core/swarm.js'
import { channelSecret } from '../core/channel.js'
import { pinProof } from '../core/pin-proof.js'
import { parseMessage } from '../core/message.js'
import { createHello, safeWrite } from '../core/legacy-ack.js'
import { parsePushCapFrame } from '../core/push-cap.js'
import { deviceCode, parseNameFrame, writeName } from '../core/peer-name.js'
import { NO_UDP_LINES } from '../core/network-check.js'
import { admitPeer } from '../core/peer-gate.js'
import { scheduleAt } from '../core/expiry.js'
import * as identityStore from '../storage/identity.js'
import * as pinsStore from '../storage/pins.js'
import * as messagesStore from '../storage/messages.js'
import * as contactsStore from '../storage/contacts.js'
import * as peerNames from '../storage/peer-names.js'
import * as pushCaps from '../storage/push-caps.js'
import { myName } from '../storage/profile.js'
import { admitRequester, receiveMessage } from './chat.js'
import { openEngine } from './send.js'
import { createReporter } from './listen-report.js'

export async function cmdListen({ pin: pinFilter, json = false, exec = null } = {}) {
  // Each message as a line for people, or as JSON (--json), and to a command of the user's (--exec).
  const report = createReporter({ json, exec })
  // With --json, stdout carries only the messages; the // lines go to stderr.
  const note = json ? line => process.stderr.write(line + '\n') : line => console.log(chalk.gray(line))
  const identity = identityStore.load()
  if (!identity) {
    note('// not initialized. run: 0x0 init')
    process.exit(1)
  }

  const pins = pinFilter
    ? [pinsStore.findByValue(pinFilter)].filter(Boolean)
    : pinsStore.getActive()

  // The contacts talked to lately are waited for too (unless one PIN was asked for): someone we
  // reached on their address can only answer while we are there, as `c0x0 pipe` is.
  const contacts = pinFilter ? null : await listenContacts(report)

  if (pins.length === 0 && !contacts?.recent.length) {
    note('// no active pins')
    await contacts?.engine.shutdown().catch(() => {})
    process.exit(0)
  }

  const count = contacts?.recent.length
    ? `${pins.length} pin(s) and ${contacts.recent.length} contact(s)`
    : `${pins.length} pin(s)`
  note(`// listening on ${count}...`)
  note('// ctrl+c to stop')
  if (!json) console.log()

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
      // A public PIN takes every requester, each in a thread of its own with its own decision
      // (one denied in `0x0 web` is closed here before anything is written or kept); any other
      // PIN belongs to the first device that used it (ADR 0012).
      if (pin.type === 'lobby') {
        if (!admitRequester(topic, conn)) return
      } else {
        const { peer, rejected } = admitPeer({ channelId: topic.toString('hex'), conn, peerInfo })
        if (rejected && !turnedAway.has(rejected)) {
          turnedAway.add(rejected)
          note(`// [${pin.label || pin.value}] another device is waiting. check with them, then allow it in: 0x0 web`)
        }
        if (!peer) return
      }

      const pubKeyHex = conn.remotePublicKey?.toString('hex') ?? null
      const isLobby = pin.type === 'lobby'
      // The same chat keys as the web UI and MCP engine (src/web/api.js), so all of them share
      // what a device said about itself: a direct PIN is one chat, a public PIN one per requester.
      const channel = isLobby
        ? (pubKeyHex ? `lobby:${pin.id}:${pin.valueHash}:${pubKeyHex.slice(0, 16)}` : null)
        : `pin:${pin.id}:${pin.valueHash}`
      // Once the device on the other side was let in: hello (delivery receipts, ADR 0010; a phone
      // shares its capability in return, ADR 0011), then my name (ADR 0017).
      safeWrite(conn, createHello())
      writeName(conn, myName())

      // 公開鍵で連絡先を自動識別・保存（送信者番号は不明なので 'unknown'）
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
        if (msg.type === 'name') {
          if (channel) peerNames.apply(channel, pubKeyHex, parseNameFrame(msg))
          return
        }
        // A phone's capability to be woken later (ADR 0011): direct PINs only, as in the engine.
        if (msg.type === 'push-cap') {
          if (!isLobby) pushCaps.apply(channel, parsePushCapFrame(msg))
          return
        }
        if (msg.type === 'message' && typeof msg.content !== 'string') return
        if (msg.type === 'file' && typeof msg.data !== 'string') return
        if (msg.type !== 'message' && msg.type !== 'file') return

        const store = () => {
          messagesStore.append(pin.value, {
            from: 'peer', content: msg.type === 'message' ? msg.content : undefined,
            type: msg.type, filename: msg.filename, mimeType: msg.mimeType, isMine: false,
            pubKeyHex: isLobby ? (pubKeyHex || null) : null
          })

          const time = new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })
          // The name they gave themselves is never proof of who they are: shown next to the PIN
          // and their device's code, never instead of them.
          const name = channel && pubKeyHex ? peerNames.get(channel, pubKeyHex) : ''
          const label = (pin.label ? `[${pin.label}]` : `[${pin.value}]`) +
            (name ? ` ~${name} (${deviceCode(pubKeyHex)})` : '')
          const display = msg.type === 'message' ? msg.content : `file: ${msg.filename || 'file'}`
          report({
            line: chalk.gray(`[${time}] ${label} `) + chalk.hex('#aaaaaa')(display),
            event: {
              type: msg.type,
              via: isLobby ? 'public_pin' : 'pin',
              pin: pin.value,
              pin_label: pin.label || '',
              ...(name ? { claimed_name: name } : {}),
              ...(pubKeyHex ? { device: deviceCode(pubKeyHex) } : {}),
              ...(msg.type === 'message' ? { content: msg.content } : { filename: msg.filename || 'file', mime_type: msg.mimeType || null }),
              received_at: new Date().toISOString()
            }
          })
        }
        // A message is ACKed once stored, and a resend of one already stored is only ACKed
        // again (ADR 0010). Files are stored as they come, without a receipt (as in the engine).
        if (msg.type === 'message') {
          if (receiveMessage({ msg, conn, channel, store }) !== 'stored') return
        } else {
          store()
        }

        if (pin.expiry === 'once') await stop({ revoke: true })
      })
    }
    swarm = openChannel(topic, pinProof(identity.number, pin.value), onConnection)
    swarm.join(topic, { server: true, client: true })
    network ??= swarm.network
  }

  network?.onRecovered(() => note('// network reached. listening'))
  network?.settled.then((state) => {
    if (state === 'no_reply') for (const line of NO_UDP_LINES) note(line)
  })

  process.on('SIGINT', async () => {
    if (!json) console.log()
    note('// stopping...')
    for (const stop of stopPinListeners) await stop()
    await contacts?.engine.shutdown().catch(() => {})
    process.exit(0)
  })
}

// The engine of `0x0 web` and `c0x0 mcp` (src/web/api.js) waits for the contacts: receipts, their
// name, their phone's way to be woken and what was queued for them all work as there.
async function listenContacts(report) {
  const { engine, channel } = openEngine()
  const recent = await engine.listenContacts()
  channel.on('event', (event) => {
    if (event.event !== 'contact.message.received') return
    const contact = contactsStore.findById(event.contactId)
    if (!contact) return
    const time = new Date(event.data?.timestamp || Date.now()).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })
    // As on a PIN: the name they gave themselves is shown next to their address and device code.
    const key = event.peer?.key
    const label = `[${contact.label || `${contact.theirNumber}/${contact.theirPin}`}]` +
      (event.claimedName && key ? ` ~${event.claimedName} (${deviceCode(key)})` : '')
    report({
      line: chalk.gray(`[${time}] ${label} `) + chalk.hex('#aaaaaa')(event.data?.content ?? ''),
      event: {
        type: 'message',
        via: 'contact',
        from: `${contact.theirNumber}/${contact.theirPin}`,
        contact_label: contact.label || '',
        ...(event.claimedName ? { claimed_name: event.claimedName } : {}),
        ...(key ? { device: deviceCode(key) } : {}),
        content: event.data?.content ?? '',
        received_at: new Date(event.data?.timestamp || Date.now()).toISOString()
      }
    })
  })
  return { engine, recent }
}
