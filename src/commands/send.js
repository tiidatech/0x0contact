import { EventEmitter } from 'events'
import chalk from 'chalk'
import ora from 'ora'
import { createApiHandler } from '../web/api.js'
import { STRONG_PIN } from '../core/pin-proof.js'
import { publicRelays, relayUrl } from '../core/relay-setting.js'
import { addressTag, redactEvent } from '../core/redact.js'
import { NO_UDP_LINES, SHORT_PIN_LINES, UNMARKED_LINES, networkNotPermitted } from '../core/network-check.js'
import { PEER_REFUSED, PEER_UNPROVEN } from '../core/peer-gate.js'
import { PUSH_CAP } from '../core/push-cap.js'
import { pushSendingEnabled } from '../core/push-notify.js'
import * as identityStore from '../storage/identity.js'
import * as messagesStore from '../storage/messages.js'
import * as queueStore from '../storage/queue.js'
import * as pushCaps from '../storage/push-caps.js'
import { checkConnectFiles } from '../storage/connect-files.js'
import * as contactsStore from '../storage/contacts.js'
import { contactEventOf, contactMessageLine, jsonLine } from './listen-report.js'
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
  const identity = loadIdentity(gray)
  if (!identity) process.exit(1)
  return identity
}

// The same, saying it with `note` and returning null, for a caller that still has to print its
// result (--json).
export function loadIdentity(note) {
  const identity = identityStore.load()
  if (!identity) {
    note('// not initialized. run: c0x0 init')
    return null
  }
  checkConnectFiles()
  return identity
}

// Why nothing was found, for an address with this PIN: the network, else the other side.
export function nothingFoundLines(engine, pin, contact) {
  if (unmarked(engine, contact)) return [...UNMARKED_LINES]
  if (engine.networkState() === 'no_reply') {
    return [...(pin.length < STRONG_PIN && publicRelays() ? SHORT_PIN_LINES : NO_UDP_LINES)]
  }
  return publicRelays()
    ? ['// nothing found. they may be offline, or not have public relays on (both sides need ZX0_PUBLIC_RELAYS)']
    : []
}

// The same as a short code, for --json (`reason`, docs/0x0-cli-spec.md).
export function nothingFoundReason(engine, pin, contact) {
  if (unmarked(engine, contact)) return 'relays_only_unmarked'
  if (engine.networkState() === 'no_reply') {
    if (pin.length < STRONG_PIN && publicRelays()) return 'short_pin_no_relays'
    return relayUrl() ? 'relay_unreachable' : networkNotPermitted() ? 'network_not_permitted' : 'no_udp'
  }
  return 'peer_offline'
}

// Only public relays get through from here, and the link they gave has no public relays mark.
export function unmarked(engine, contact) {
  return contact?.theirRelays === false && engine.relaysOnly()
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
// printed here, one line a message as `listen` prints it. `print` writes one line; it also gets
// the object `listen --json` prints for it. It is kept for `listen --exec` too, before the receipt
// goes out (exec-pending.js): its command runs for it later.
export function showReceived(channel, print) {
  channel.on('event', event => {
    if (event.event !== 'contact.message.received') return
    const contact = contactsStore.findById(event.contactId)
    if (!contact) return
    const object = contactEventOf(event, contact)
    execPending.add(object)
    print(contactMessageLine(event, contact), object)
  })
}

// With --json: what arrives is one object a line on stdout, as `listen --json` prints it (with
// --redact, its address as a tag), and the // lines go to stderr. A reader that went away only
// loses the output: what was received is stored and kept for `listen --exec` all the same.
export function jsonOutput({ redact = false } = {}) {
  process.stdout.on('error', () => {})
  return {
    note: line => process.stderr.write(line + '\n'),
    message: object => process.stdout.write(jsonLine(redact ? redactEvent(object) : object)),
    result: object => process.stdout.write(jsonLine({ type: 'result', ...object }))
  }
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
  await flushed()
  process.exit(code)
}

// The result line written before exiting: a pipe to a slow reader may still hold it (macOS
// writes to pipes asynchronously). Not waited for long if nobody reads.
export function flushed() {
  if (!process.stdout.writableLength) return Promise.resolve()
  return new Promise(resolve => {
    process.stdout.once('drain', resolve)
    setTimeout(resolve, 1_000)
  })
}

// relays: whether the link given carries the public relays mark (uri.js); undefined when not a link.
// json: the // lines go to stderr and stdout gets one JSON object a line: what arrived meanwhile
// (`"type":"message"`, as `listen --json`), then the result (`"type":"result"`), always last.
// redact: the address in that output is a tag (core/redact.js). Exit codes are the same with or
// without --json (docs/0x0-cli-spec.md): `status` is what tells delivered, sent and queued apart.
export async function cmdSend(theirNumber, pin, content, { relays, json = false, redact = false } = {}) {
  const out = json ? jsonOutput({ redact }) : null
  const note = out ? out.note : gray
  // What --json says at the end (status and reason codes: docs/0x0-cli-spec.md).
  const to = redact ? addressTag(theirNumber, pin) : `${theirNumber}/${pin}`
  const state = { id: null, woke: false, received: 0 }
  let ended = false
  const result = (status, reason = null) => {
    ended = true
    out?.result({ status, to, id: state.id, woke: state.woke, reason, received: state.received })
  }
  // Before anything is opened: said, and the process ends by itself (exit code 1).
  const refuse = (line, reason) => {
    if (line) note(line)
    result('not_sent', reason)
    process.exitCode = 1
  }

  const me = out ? loadIdentity(note) : loadIdentityOrExit()
  if (!me) return refuse(null, 'not_initialized')
  // Nothing of ours listens for our own number (listenAll leaves it out): it would wait for ever.
  if (theirNumber === me.number) return refuse('// not sent: that is your own address', 'own_address')
  const started = Date.now()
  let deadline = started + TTL
  const secondsLeft = () => Math.max(0, Math.ceil((deadline - Date.now()) / 1000))

  // Before anything is opened: an empty or too long message is not an address problem. Blank
  // (only spaces or new lines) is empty, as in the web UI and chat.
  const length = String(content ?? '').length
  if (!content || !String(content).trim() || length > MAX_CONTENT_UNITS) {
    return length <= MAX_CONTENT_UNITS
      ? refuse('// not sent: the message is empty', 'empty')
      : refuse(`// not sent: the message is too long: ${length} of at most ${MAX_CONTENT_UNITS} (most emoji count as 2)`, 'too_long')
  }

  // With --json nothing spins: stdout is for the objects, and stderr for the // lines.
  const spinner = ora({ text: chalk.gray(`connecting to ${theirNumber}...`), color: 'white', isSilent: json })
  spinner.start()
  // A line above the spinner, which keeps going.
  const say = out ? note : line => aboveSpinner(spinner, chalk.gray(line))
  // The last word, once the spinner stopped.
  // linger: let their last frames (name, wake-up capability) arrive first.
  const done = async (code, status, reason, lines = [], { linger = false } = {}) => {
    spinner.stop()
    for (const line of lines) note(line)
    if (linger) await sleep(LINGER_MS)
    result(status, reason)
    return close(engine, code)
  }

  // Ctrl+C while waiting: stop waiting and say where the message is (below).
  const interrupted = onStop()

  const { engine, channel } = openEngine()
  showReceived(channel, (line, object) => {
    // After the result nothing more is printed (it is the last line); it is kept all the same.
    if (ended) return
    state.received++
    if (out) out.message(object)
    else aboveSpinner(spinner, line)
  })
  // Creates the contact if there is none (or reuses it) and starts looking for them.
  const contact = await engine.dispatch({ cmd: 'chat.start', theirNumber, theirPin: pin, theirRelays: relays })
  if (!contact) return done(1, 'not_sent', 'not_an_address', [`// not sent: ${theirNumber} / ${pin} is not an address`])
  if (interrupted.code) return done(interrupted.code, 'not_sent', 'stopped', ['// not sent'])
  const target = { contactId: contact.id }

  // Another device than the known one answered and got nothing. The known one may still answer.
  let refusedTimer = null
  let unproven = false // no device was known there, and the one that answered did not prove the PIN
  channel.on('event', event => {
    if (event.event === 'peer.waiting' && event.contactId === contact.id && event.first) unproven = true
    if (event.event === 'peer.waiting' && event.contactId === contact.id && !refusedTimer && !engine.isConnected(target)) {
      refusedTimer = setTimeout(() => { refusedTimer = 'expired' }, REFUSED_GRACE_MS)
    }
  })

  // Queued first; written (with older queued messages to them) as soon as they are connected.
  const sent = await engine.dispatch({ cmd: 'contact.message.send', contactId: contact.id, content })
  state.id = sent?.localId ?? null
  if (!sent || sent.status === 'untrusted') return notSent(sent?.localId)

  // The engine wakes their phone 8 s after queueing if they are still not connected (push.notified).
  const capChannel = `contact:${contact.id}`
  const wakeAt = Date.now() + PUSH_CAP.notifyDelayMs + 100
  let wakeChecked = false
  // Told by the engine when it asked the relay to wake their phone.
  let wokeSaid = false
  channel.on('event', event => { if (event.event === 'push.notified' && event.channel === capChannel) state.woke = true })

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
    const outcome = engine.deliveryOutcome(sent.localId)
    if (outcome !== undefined) {
      // 'delivered': their receipt came. 'sent': written to a 0x0 too old to send receipts.
      return done(0, outcome === 'delivered' ? 'delivered' : 'sent', outcome === 'delivered' ? null : 'old_version', ['[sent]'], { linger: true })
    }
    const other = elsewhere()
    if (other === 'sent') return done(0, 'sent', 'elsewhere', ['[sent]'])
    // Taken off the queue and not in their history a moment later: removed (queue --clear,
    // contact remove), not sent. Unless this process already wrote it to them.
    if (other === 'removed' && !removedSince) removedSince = Date.now()
    if (other === 'removed' && Date.now() - removedSince > 1000 && engine.deliveryStatus(sent.localId) !== 'sent') {
      return done(1, 'not_sent', 'removed', ['// not sent: it was taken off the queue'])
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
    if (state.woke && !wokeSaid) {
      wokeSaid = true
      say('// notified their phone. waiting up to 45 s for them to open 0x0')
      deadline = Math.max(deadline, started + WOKEN_TTL)
    }
    if (!wakeChecked && Date.now() >= wakeAt) {
      wakeChecked = true
      if (pushSendingEnabled() && !state.woke && !pushCaps.get(capChannel) && !engine.isConnected(target) && engine.deliveryOutcome(sent.localId) === undefined) {
        say('// if they use the phone app: it has not given this machine a way to wake it yet. that comes the first time both are connected')
      }
    }
    if (Date.now() >= deadline && !(refusedTimer && refusedTimer !== 'expired')) break
    // Nothing to wait for: say so now rather than after the whole wait.
    if (!connectedOnce && !state.woke && (unmarked(engine, contact) || networkNotPermitted())) break
    await sleep(TICK_MS)
  }

  spinner.stop()
  if (engine.deliveryStatus(sent.localId) === 'sent') {
    // Written, but no receipt in time: it stays queued, and they never store it twice.
    return done(0, 'sent', 'no_receipt', ['[sent]', '// no receipt from them yet. it stays queued until they confirm it'], { linger: true })
  }
  const network = nothingFoundLines(engine, pin, contact)
  const lines = engine.networkState() === 'no_reply' || unmarked(engine, contact)
    ? [...network, '// queued for delivery (TTL: 72h)']
    : ['// peer offline. queued for delivery (TTL: 72h)', ...network]
  // A notification wakes the person, not the app: the message goes when they open 0x0 while
  // this machine is there for them.
  lines.push(wokeSaid ? '// it goes when they open 0x0 while c0x0 listen runs here'
    : '// c0x0 listen sends it when they are back (it looks for them every 30 s)')
  lines.push('// c0x0 queue  — to see pending messages')
  return done(0, 'queued', nothingFoundReason(engine, pin, contact), lines)

  // Ctrl+C: the message stays queued, as when the wait runs out. It went into the queue before
  // anything was tried (ADR 0010), a killed send leaves it there too, and it may already be written
  // to them, so taking it back here could say "not sent" of a message they have. To take it back
  // while it waits: `c0x0 queue --remove <id>`.
  async function stopped() {
    if (engine.deliveryStatus(sent.localId) === 'sent') {
      return done(interrupted.code, 'sent', 'no_receipt', ['[sent]', '// no receipt from them yet. it stays queued until they confirm it'])
    }
    return done(interrupted.code, 'queued', 'stopped', [
      '// stopped. it stays queued and goes later (TTL: 72h)',
      `// c0x0 queue  — to see it; c0x0 queue --remove ${String(sent.localId).slice(0, 8)} takes it back`
    ])
  }

  // Neither sent nor kept: whoever runs this knows exactly what happened.
  async function notSent(localId) {
    if (localId) queueStore.remove(localId)
    return done(1, 'not_sent', 'untrusted', unproven
      ? [`// not sent: ${PEER_UNPROVEN}`, '// check with them, then allow it: c0x0 web']
      : [`// not sent: ${PEER_REFUSED}`, '// check with them, then allow it in: c0x0 web'])
  }
}
