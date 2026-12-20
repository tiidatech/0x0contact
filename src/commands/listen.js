import chalk from 'chalk'
import { keepAnnounced, openChannel } from '../core/swarm.js'
import { channelSecret } from '../core/channel.js'
import { pinProof } from '../core/pin-proof.js'
import { parseMessage } from '../core/message.js'
import { createHello, safeWrite } from '../core/legacy-ack.js'
import { parsePushCapFrame } from '../core/push-cap.js'
import { deviceCode, parseNameFrame, writeName } from '../core/peer-name.js'
import { NO_UDP_LINES } from '../core/network-check.js'
import { admitPeer } from '../core/peer-gate.js'
import { scheduleAt } from '../core/expiry.js'
import { replySender } from '../core/lobby-replies.js'
import { normalizePin } from '../core/uri.js'
import { labelText } from '../core/label.js'
import * as identityStore from '../storage/identity.js'
import * as pinsStore from '../storage/pins.js'
import * as messagesStore from '../storage/messages.js'
import * as contactsStore from '../storage/contacts.js'
import * as peerNames from '../storage/peer-names.js'
import * as pushCaps from '../storage/push-caps.js'
import * as receiverLock from '../storage/receiver-lock.js'
import * as queueStore from '../storage/queue.js'
import { myName } from '../storage/profile.js'
import { admitRequester, receiveMessage, unrefTimer } from './chat.js'
import { openEngine } from './send.js'
import { contactEventOf, contactMessageLine, createReporter, pinMessageEvent } from './listen-report.js'
import * as execPending from '../storage/exec-pending.js'
import { printable } from '../core/terminal-text.js'
import { checkConnectFiles } from '../storage/connect-files.js'

// PINs made, rotated or revoked and contacts added after the start are picked up this often
// (a daemon runs for days; `approve` and `pin new` are separate processes).
const RESCAN_MS = Number(process.env.ZX0_TEST_RESCAN_MS) || 30_000 // shorter in tests

// Whether a PIN listened on is still the active one. A pins.json that cannot be read right now
// (see the re-scan) does not stop it: that is decided once it can be read again.
function stillActive(pin) {
  try { return pinsStore.isCurrentActive(pin) } catch { return true }
}

export async function cmdListen({ pin: pinFilter, json = false, exec = null } = {}) {
  // Each message as a line for people, or as JSON (--json), and to a command of the user's (--exec),
  // kept in the home until it ran there (exec-pending.js).
  const report = createReporter({ json, exec, journal: execPending })
  // Until it is listening, a reader of stdout that went away only ends it (see shutdown below).
  let stopping = false
  let shutdown = () => process.exit(0)
  process.stdout.on('error', () => { if (!stopping) shutdown() })
  process.stderr.on('error', () => {}) // only the // lines: no reason to stop receiving
  // With --json, stdout carries only the messages; the // lines go to stderr.
  const note = json ? line => process.stderr.write(line + '\n') : line => console.log(chalk.gray(line))
  const identity = identityStore.load()
  if (!identity) {
    note('// not initialized. run: c0x0 init')
    process.exit(1)
  }
  checkConnectFiles()
  const pins = pinFilter
    ? [pinsStore.findByValue(normalizePin(pinFilter) || pinFilter)].filter(Boolean)
    : pinsStore.getActive()
  if (pinFilter && !pins.length) {
    note(`// pin ${pinFilter} not found, or no longer active. see: c0x0 pin list`)
    process.exit(1)
  }
  // A second receiver on this home would take some of the messages (receiver-lock.js). The lock
  // says which PINs this one receives on, so `approve` leaves only those to it.
  receiverLock.acquireOrExit({ command: 'listen', pins: pinFilter ? pins.map(pin => pin.id) : null }, note)

  // --exec runs first for what was received while it did not run: by `send`, `chat`, `pipe`, or by
  // a listen killed before its command finished. With --pin, only what came on that PIN.
  const wanted = event => !pinFilter || event.pin === pinFilter
  const earlier = report.runPending(wanted)
  if (earlier) note(`// --exec: ${earlier} message(s) received while it did not run`)

  // The contacts talked to lately are waited for too (unless one PIN was asked for): what they
  // have for us arrives once we are connected, so their address is looked on every 30 s at most.
  const contacts = pinFilter ? null : await listenContacts(report)

  if (pins.length === 0 && !contacts?.recent.length) {
    note('// nothing to wait for: no active pins, and no one written to in the last 30 days')
    note('// make a pin: c0x0 pin new')
    await contacts?.engine.shutdown().catch(() => {})
    if (report.pending()) await report.drain()
    process.exit(0)
  }

  const count = contacts?.recent.length
    ? `${pins.length} pin(s) and ${contacts.recent.length} contact(s)`
    : `${pins.length} pin(s)`
  note(`// listening on ${count}...`)
  note('// ctrl+c to stop')
  if (!json) console.log()

  const running = new Map() // `${pin.id}:${pin.valueHash}` → stop()
  // Replies to requesters on public PINs, per connection: what `approve` (or another process)
  // queued for them goes out on the connection held here (lobby-replies.js).
  const replySenders = new Map() // conn → sender
  let network = null // every PIN is on the same network, so the first one speaks for all

  for (const pin of pins) startPin(pin)

  function startPin(pin) {
    const topic = channelSecret(identity.number, pin.value)
    let swarm = null
    let stopped = false
    let expiryTimer = null

    const stop = async ({ revoke = false } = {}) => {
      if (stopped) return
      stopped = true
      expiryTimer?.cancel()
      expiryTimer = null
      try { if (revoke && pinsStore.isCurrentActive(pin)) pinsStore.revoke(pin.id) } catch {}
      running.delete(`${pin.id}:${pin.valueHash}`)
      await swarm?.destroy().catch(() => {})
    }
    running.set(`${pin.id}:${pin.valueHash}`, stop)

    if (Number.isFinite(pin.expiresAt)) {
      expiryTimer = scheduleAt(pin.expiresAt, () => stop({ revoke: true }))
    }

    const turnedAway = new Set()
    const onConnection = (conn, peerInfo) => {
      if (stopped || !stillActive(pin)) {
        conn.destroy?.()
        return
      }
      conn.on('error', () => {})
      // A public PIN takes every requester, each in a thread of its own with its own decision
      // (one denied in `c0x0 web` is closed here before anything is written or kept); any other
      // PIN belongs to the first device that used it (ADR 0012).
      if (pin.type === 'lobby') {
        if (!admitRequester(topic, conn)) return
      } else {
        const { peer, rejected } = admitPeer({ channelId: topic.toString('hex'), conn, peerInfo })
        if (rejected && !turnedAway.has(rejected)) {
          turnedAway.add(rejected)
          note(`// [${labelText(pin.label) || pin.value}] another device is waiting. check with them; to let it in, stop this listen and run: c0x0 web`)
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
      // shares its capability in return, ADR 0011), then my name (ADR 0017). A requester on a
      // public PIN then gets the replies waiting for it.
      const replies = isLobby && pubKeyHex ? replySender(pin, pubKeyHex, {
        setTimer: unrefTimer,
        onDelivered: () => note(`// [${labelText(pin.label) || pin.value}] reply delivered to ${deviceCode(pubKeyHex)}`)
      }) : null
      if (replies) {
        replySenders.set(conn, replies)
        conn.on('close', () => { replies.detach(conn); replySenders.delete(conn) })
        replies.attach(conn)
      } else {
        safeWrite(conn, createHello())
      }
      writeName(conn, myName())
      replies?.flush(conn)

      // 公開鍵で連絡先を自動識別・保存（送信者番号は不明なので 'unknown'）
      if (pubKeyHex) {
        try {
          let c = contactsStore.findByPublicKey(pubKeyHex)
          if (!c) {
            c = contactsStore.create({ theirNumber: 'unknown', theirPin: pin.value, peerPublicKey: pubKeyHex })
          } else if (!c.peerPublicKey) {
            contactsStore.updatePublicKey(c.id, pubKeyHex)
          }
        } catch {} // a damaged contacts.json: the message is still received
      }

      conn.on('data', async (data) => {
        if (stopped || !stillActive(pin)) {
          await stop({ revoke: true })
          return
        }
        const msg = parseMessage(data)
        if (!msg) return
        if (replies && msg.type === 'hello') return replies.onHello(conn, msg)
        if (replies && msg.type === 'ack') return void replies.onAck(conn, msg)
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
          const label = (pin.label ? `[${labelText(pin.label)}]` : `[${pin.value}]`) +
            (name ? ` ~${name} (${deviceCode(pubKeyHex)})` : '')
          // Printed without the control characters a terminal would act on; kept and --json as sent.
          const display = printable(msg.type === 'message' ? msg.content : `file: ${msg.filename || 'file'}`, { block: true })
          report({
            line: chalk.gray(`[${time}] ${label}: `) + chalk.hex('#aaaaaa')(display),
            event: pinMessageEvent({ pin, msg, name, pubKeyHex })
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
    keepAnnounced(swarm, swarm.join(topic, { server: true, client: true }))
    network ??= swarm.network
  }

  // What another process queued for a requester connected here goes out at once.
  const stopQueueWatch = queueStore.watch(() => {
    for (const [conn, replies] of replySenders) replies.flush(conn)
  })

  // New and rotated PINs are listened on, revoked and expired ones left; new contacts waited for.
  // A damaged pins.json (another process writing it, a disk problem) is said once; the PINs
  // already listened on stay, and it is read again next time.
  let damaged = false
  const rescan = setInterval(() => void rescanOnce().catch(() => {}), RESCAN_MS)
  rescan.unref?.()
  async function rescanOnce() {
    let active
    try {
      active = pinsStore.getActive().filter(pin => !pinFilter || pin.value === pinFilter)
      damaged = false
    } catch (error) {
      if (!damaged) note(`// ${String(error?.message ?? error).split('\n')[0]}. still listening on the pins found before`)
      damaged = true
      return
    }
    const keys = new Set(active.map(pin => `${pin.id}:${pin.valueHash}`))
    for (const [key, stop] of [...running]) if (!keys.has(key)) await stop()
    for (const pin of active) {
      if (running.has(`${pin.id}:${pin.valueHash}`)) continue
      startPin(pin)
      note(`// listening on ${pin.label ? `[${labelText(pin.label)}] ` : ''}${pin.value}`)
    }
    if (contacts) {
      const before = contacts.recent.length
      contacts.recent = await contacts.engine.listenContacts().catch(() => contacts.recent)
      if (contacts.recent.length > before) note(`// waiting for ${contacts.recent.length} contact(s)`)
    }
    // What `send` or `queue --send` received meanwhile.
    report.runPending(wanted)
  }

  network?.onRecovered(() => note('// network reached. listening'))
  network?.settled.then((state) => {
    if (state === 'no_reply') for (const line of NO_UDP_LINES) note(line)
  })

  // ctrl+c, or the stop signal of launchd / systemd: nothing more is received, then the --exec
  // runs for what was already received (and ACKed, so never sent again) still happen, for up to
  // a minute. A second signal ends it at once. A reader of stdout that went away (EPIPE) ends it
  // the same way, quietly: what arrives after that stays with the sender.
  shutdown = async () => {
    if (stopping) {
      report.stop()
      process.exit(0)
    }
    stopping = true
    if (!json) console.log()
    note('// stopping...')
    clearInterval(rescan)
    stopQueueWatch()
    // Leaving the network can take long when it does not answer; nothing is lost by not waiting
    // more than 3 s for it. The --exec runs below are waited for on their own.
    const leave = Promise.all([
      ...[...running.values()].map(stop => stop()),
      contacts?.engine.shutdown().catch(() => {})
    ])
    await Promise.race([leave, new Promise(resolve => setTimeout(resolve, 3_000).unref())])
    if (report.pending()) {
      note(`// running --exec for ${report.pending()} message(s) first. stop again to leave them for the next start`)
      await report.drain()
    }
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  process.on('SIGHUP', shutdown) // the terminal was closed, or an ssh session ended
}

// The engine of `c0x0 web` and `c0x0 mcp` (src/web/api.js) waits for the contacts: receipts, their
// name, their phone's way to be woken and what was queued for them all work as there.
async function listenContacts(report) {
  const { engine, channel } = openEngine()
  const recent = await engine.listenContacts()
  channel.on('event', (event) => {
    if (event.event !== 'contact.message.received') return
    const contact = contactsStore.findById(event.contactId)
    if (!contact) return
    // As on a PIN: the name they gave themselves is shown next to their address and device code.
    report({
      line: contactMessageLine(event, contact),
      event: contactEventOf(event, contact)
    })
  })
  return { engine, recent }
}

