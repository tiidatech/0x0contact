import { EventEmitter } from 'events'
import chalk from 'chalk'
import ora from 'ora'
import { createApiHandler } from '../web/api.js'
import { STRONG_PIN } from '../core/pin-proof.js'
import { publicRelays } from '../core/relay-setting.js'
import { NO_UDP_LINES, SHORT_PIN_LINES } from '../core/network-check.js'
import { PEER_REFUSED } from '../core/peer-gate.js'
import { PUSH_CAP } from '../core/push-cap.js'
import { pushSendingEnabled } from '../core/push-notify.js'
import * as identityStore from '../storage/identity.js'
import * as messagesStore from '../storage/messages.js'
import * as queueStore from '../storage/queue.js'
import * as pushCaps from '../storage/push-caps.js'
import { checkConnectFiles } from '../storage/connect-files.js'
import * as contactsStore from '../storage/contacts.js'
import { contactEventOf, contactMessageLine } from './listen-report.js'
import * as execPending from '../storage/exec-pending.js'

// `send` and `queue --send` drive the same engine as `c0x0 web` and `c0x0 mcp` (src/web/api.js),
// in this process and only for the contact they send to: it never listens on our own PINs. So
// the other side gets our name (ADR 0017), we keep the way they gave us to wake their phone
// (ADR 0011), older queued messages to them go out too, and delivery is confirmed (ADR 0010).

// How long to look for the peer before the message is queued. Public relays take longer: a phone
// that just came to the front answered after 13 s, and behind a slow proxy a relay takes up to 20 s.
export const TTL = publicRelays() ? 45_000 : 10_000
// After a wake-up (docs/adr/0011), wait at least this long: the phone has to be opened first.
export const WOKEN_TTL = 45_000
// Once connected, how long to wait for their receipt (an older 0x0 sends none: 3 s, legacy-ack.js).
export const RECEIPT_MS = 10_000
// As the engine takes it (api.js validateContent): counted in UTF-16 units, as JavaScript counts
// length, so most emoji count as 2. Said that way when a message is refused.
const MAX_CONTENT_UNITS = 65_536
// After another device answered, how long the known one may still do so (as peer-gate.js).
const REFUSED_GRACE_MS = 10_000
// Let the last frames (their name, their wake-up capability) arrive before closing.
const LINGER_MS = 500
const TICK_MS = 200

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const gray = line => console.log(chalk.gray(line))

// The engine speaks over a WebSocket; this stands in for one inside the process (as in mcp/server.js).
class LocalChannel extends EventEmitter {
  OPEN = 1
  readyState = 0
  send(raw) { this.emit('event', JSON.parse(raw)) }
}

// The engine, with its events on `channel`. Opened after creation, so it builds no UI snapshot.
export function openEngine() {
  const channel = new LocalChannel()
  const engine = createApiHandler(channel)
  channel.readyState = channel.OPEN
  return { engine, channel }
}

export function loadIdentityOrExit() {
  const identity = identityStore.load()
  if (!identity) {
    gray('// not initialized. run: c0x0 init')
    process.exit(1)
  }
  checkConnectFiles()
  return identity
}

// Why nothing was found, for an address with this PIN: the network, else the other side.
export function nothingFoundLines(engine, pin) {
  if (engine.networkState() === 'no_reply') {
    return [...(pin.length < STRONG_PIN && publicRelays() ? SHORT_PIN_LINES : NO_UDP_LINES)]
  }
  return publicRelays()
    ? ['// nothing found. they may be offline, or not have public relays on (both sides need ZX0_PUBLIC_RELAYS)']
    : []
}

// Ctrl+C, and the stop signals agent tool runners and closed terminals send (SIGTERM, SIGHUP):
// the command stops waiting and says where the message is, instead of ending without a word.
// `code` is set once one came (128 + the signal's number); a second one exits at once, without
// waiting for the network to close.
const STOP_SIGNALS = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }
export function onStop() {
  const state = { code: 0 }
  for (const [signal, code] of Object.entries(STOP_SIGNALS)) {
    process.on(signal, () => {
      if (state.code) process.exit(state.code)
      state.code = code
    })
  }
  return state
}

// What arrives while connected (what they had queued for us goes out as soon as we connect,
// ADR 0010) is stored and acknowledged by the engine, so a later `listen` never shows it: it is
// printed here, one line a message as `listen` prints it. `print` writes one line. It is kept for
// `listen --exec` too, before the receipt goes out (exec-pending.js): its command runs for it later.
export function showReceived(channel, print) {
  channel.on('event', event => {
    if (event.event !== 'contact.message.received') return
    const contact = contactsStore.findById(event.contactId)
    if (!contact) return
    execPending.add(contactEventOf(event, contact))
    print(contactMessageLine(event, contact))
  })
}

// A line above a spinner that keeps going (or a plain line once it stopped).
export function aboveSpinner(spinner, line) {
  if (!spinner.isSpinning) return console.log(line)
  spinner.clear()
  console.log(line)
  spinner.render()
}

export async function close(engine, code) {
  await engine.shutdown().catch(() => {})
  process.exit(code)
}

export async function cmdSend(theirNumber, pin, content) {
  const me = loadIdentityOrExit()
  // Nothing of ours listens for our own number (listenAll leaves it out): it would wait for ever.
  if (theirNumber === me.number) {
    gray('// not sent: that is your own address')
    process.exit(1)
  }
  const started = Date.now()
  let deadline = started + TTL
  const secondsLeft = () => Math.max(0, Math.ceil((deadline - Date.now()) / 1000))

  // Before anything is opened: an empty or too long message is not an address problem. Blank
  // (only spaces or new lines) is empty, as in the web UI and chat.
  const length = String(content ?? '').length
  if (!content || !String(content).trim() || length > MAX_CONTENT_UNITS) {
    gray(length <= MAX_CONTENT_UNITS ? '// not sent: the message is empty'
      : `// not sent: the message is too long: ${length} of at most ${MAX_CONTENT_UNITS} (most emoji count as 2)`)
    process.exit(1)
  }

  const spinner = ora({ text: chalk.gray(`connecting to ${theirNumber}...`), color: 'white' }).start()
  // A line above the spinner, which keeps going.
  const say = line => aboveSpinner(spinner, chalk.gray(line))

  // Ctrl+C while waiting: stop waiting and say where the message is (below).
  const interrupted = onStop()

  const { engine, channel } = openEngine()
  showReceived(channel, line => aboveSpinner(spinner, line))
  // Creates the contact if there is none (or reuses it) and starts looking for them.
  const contact = await engine.dispatch({ cmd: 'chat.start', theirNumber, theirPin: pin })
  if (!contact) {
    spinner.stop()
    gray(`// not sent: ${theirNumber} / ${pin} is not an address`)
    await close(engine, 1)
  }
  if (interrupted.code) {
    spinner.stop()
    gray('// not sent')
    return close(engine, interrupted.code)
  }
  const target = { contactId: contact.id }

  // Another device than the known one answered and got nothing. The known one may still answer.
  let refusedTimer = null
  channel.on('event', event => {
    if (event.event === 'peer.waiting' && event.contactId === contact.id && !refusedTimer && !engine.isConnected(target)) {
      refusedTimer = setTimeout(() => { refusedTimer = 'expired' }, REFUSED_GRACE_MS)
    }
  })

  // Queued first; written (with older queued messages to them) as soon as they are connected.
  const sent = await engine.dispatch({ cmd: 'contact.message.send', contactId: contact.id, content })
  if (!sent || sent.status === 'untrusted') return notSent(sent?.localId)

  // The engine wakes their phone 8 s after queueing if they are still not connected (push.notified).
  const capChannel = `contact:${contact.id}`
  const wakeAt = Date.now() + PUSH_CAP.notifyDelayMs + 100
  let wakeChecked = false
  // Told by the engine when it asked the relay to wake their phone.
  let woke = false
  let wokeSaid = false
  channel.on('event', event => { if (event.event === 'push.notified' && event.channel === capChannel) woke = true })

  // Another 0x0 process of this home (a second send, listen, mcp) may write it first: it goes out
  // with what waits for them there, and leaves the shared queue. Ours then never completes.
  const elsewhere = () => {
    if (queueStore.loadAll().some(i => i.id === sent.localId)) return null
    if (process.env.ZX0_HISTORY === 'off') return 'sent'
    // That process keeps it in the contact's history right after taking it off the queue.
    return messagesStore.listContact(contact.id).some(m => m.localId === sent.localId) ? 'sent' : 'removed'
  }

  let connectedOnce = false
  let removedSince = 0
  while (true) {
    // Gone from the queue without us is told apart below (elsewhere): a `c0x0 listen` of this home
    // connected to them wrote it on its connection and got the receipt, or it was taken back.
    if (engine.deliveryOutcome(sent.localId) !== undefined) {
      spinner.stop()
      gray('[sent]')
      await sleep(LINGER_MS)
      return close(engine, 0)
    }
    const other = elsewhere()
    if (other === 'sent') {
      spinner.stop()
      gray('[sent]')
      return close(engine, 0)
    }
    // Taken off the queue and not in their history a moment later: removed (queue --clear,
    // contact remove), not sent. Unless this process already wrote it to them.
    if (other === 'removed' && !removedSince) removedSince = Date.now()
    if (other === 'removed' && Date.now() - removedSince > 1000 && engine.deliveryStatus(sent.localId) !== 'sent') {
      spinner.stop()
      gray('// not sent: it was taken off the queue')
      return close(engine, 1)
    }
    if (interrupted.code) return stopped()
    // Another device answered and the known one did not come back. Unless ours already went out to
    // the known one before (written, no receipt yet): then it is not taken back.
    if (refusedTimer === 'expired' && !engine.isConnected(target) && engine.deliveryStatus(sent.localId) !== 'sent') return notSent(sent.localId)
    if (engine.isConnected(target)) {
      if (refusedTimer && refusedTimer !== 'expired') clearTimeout(refusedTimer)
      refusedTimer = null
      if (!connectedOnce) {
        connectedOnce = true
        deadline = Math.max(deadline, Date.now() + RECEIPT_MS)
        spinner.text = chalk.gray(`sending to ${theirNumber}...`)
      }
    } else if (!connectedOnce) {
      spinner.text = chalk.gray(`connecting to ${theirNumber}... queued in ${secondsLeft()} s`)
    }
    if (woke && !wokeSaid) {
      wokeSaid = true
      say('// notified their phone. waiting up to 45 s for them to open 0x0')
      deadline = Math.max(deadline, started + WOKEN_TTL)
    }
    if (!wakeChecked && Date.now() >= wakeAt) {
      wakeChecked = true
      if (pushSendingEnabled() && !woke && !pushCaps.get(capChannel) && !engine.isConnected(target) && engine.deliveryOutcome(sent.localId) === undefined) {
        say('// if they use the phone app: it has not given this machine a way to wake it yet. that comes the first time both are connected')
      }
    }
    if (Date.now() >= deadline && !(refusedTimer && refusedTimer !== 'expired')) break
    await sleep(TICK_MS)
  }

  spinner.stop()
  if (engine.deliveryStatus(sent.localId) === 'sent') {
    // Written, but no receipt in time: it stays queued, and they never store it twice.
    gray('[sent]')
    gray('// no receipt from them yet. it stays queued until they confirm it')
    await sleep(LINGER_MS)
    return close(engine, 0)
  }
  const network = nothingFoundLines(engine, pin)
  if (engine.networkState() === 'no_reply') {
    for (const line of network) gray(line)
    gray('// queued for delivery (TTL: 72h)')
  } else {
    gray('// peer offline. queued for delivery (TTL: 72h)')
    for (const line of network) gray(line)
  }
  // A notification wakes the person, not the app: the message goes when they open 0x0 while
  // this machine is there for them.
  if (wokeSaid) gray('// it goes when they open 0x0 while c0x0 listen runs here')
  else gray('// c0x0 listen sends it when they are back (it looks for them every 30 s)')
  gray('// c0x0 queue  — to see pending messages')
  return close(engine, 0)

  // Ctrl+C: the message stays queued, as when the wait runs out. It went into the queue before
  // anything was tried (ADR 0010), a killed send leaves it there too, and it may already be written
  // to them, so taking it back here could say "not sent" of a message they have. To take it back
  // while it waits: `c0x0 queue --remove <id>`.
  async function stopped() {
    spinner.stop()
    if (engine.deliveryStatus(sent.localId) === 'sent') {
      gray('[sent]')
      gray('// no receipt from them yet. it stays queued until they confirm it')
    } else {
      gray('// stopped. it stays queued and goes later (TTL: 72h)')
      gray(`// c0x0 queue  — to see it; c0x0 queue --remove ${String(sent.localId).slice(0, 8)} takes it back`)
    }
    return close(engine, interrupted.code)
  }

  // Neither sent nor kept: whoever runs this knows exactly what happened.
  async function notSent(localId) {
    spinner.stop()
    if (localId) queueStore.remove(localId)
    gray(`// not sent: ${PEER_REFUSED}`)
    gray('// check with them, then allow it in: c0x0 web')
    return close(engine, 1)
  }
}
