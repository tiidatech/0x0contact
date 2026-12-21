import chalk from 'chalk'
import ora from 'ora'
import * as queueStore from '../storage/queue.js'
import * as contactsStore from '../storage/contacts.js'
import * as pinsStore from '../storage/pins.js'
import { localDateTime as when, printable } from '../core/terminal-text.js'
import { labelText } from '../core/label.js'
import { addressTag, tagOf } from '../core/redact.js'

// The // lines for people. With --json they go to stderr, and stdout carries only JSON.
let gray = line => console.log(chalk.gray(line))
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const PREVIEW = 60 // characters of a message shown

// Time left, rounded up: a message that just went in has 72h, one with 30 minutes left 30m.
function timeLeft(ms) {
  if (ms <= 0) return '0m'
  return ms < 3_600_000 ? `${Math.ceil(ms / 60_000)}m` : `${Math.ceil(ms / 3_600_000)}h`
}

// One line of a message: line breaks shown as ⏎, no control characters, and cut between
// characters as people see them (an emoji is never cut in half).
function preview(content) {
  const flat = printable(content, { oneLine: true })
  const shown = []
  for (const { segment } of new Intl.Segmenter().segment(flat)) {
    if (shown.length === PREVIEW) return shown.join('') + '…'
    shown.push(segment)
  }
  return shown.join('')
}

// The short id shown for a queued message, to take it back with --remove.
const shortId = item => String(item.id).slice(0, 8)

export async function cmdQueue(opts = {}) {
  const json = Boolean(opts.json)
  if (json) {
    gray = line => process.stderr.write(line + '\n')
    process.stdout.on('error', () => {})
  }
  // One at a time: --remove with --clear used to clear everything, and --send ignored --clear.
  const asked = [opts.send && '--send', opts.clear && '--clear', opts.remove !== undefined && '--remove'].filter(Boolean)
  if (asked.length > 1) {
    gray(`// ${asked.join(' and ')} go one at a time`)
    process.exitCode = 1
    return
  }
  if (opts.send) return sendQueued({ json })
  if (opts.clear) return clear({ json })
  if (opts.remove !== undefined) return removeOne(opts.remove, { json })
  queueStore.purgeExpired()
  const items = queueStore.loadAll()

  if (json) {
    printJson(items.map(listed))
    return
  }

  if (items.length === 0) {
    gray('// no pending messages')
    return
  }

  console.log(chalk.gray(`// ${items.length} pending message(s)\n`))

  for (const item of items) {
    const dest = item.type === 'contact'
      ? `${item.theirNumber} / ${item.pin}`
      : item.peer ? `pin:${item.pinId?.slice(0, 8)}… to ${item.peer.slice(0, 16)}…` : `pin:${item.pinId?.slice(0, 8)}…`

    console.log(chalk.white(`  ${shortId(item)}  → ${dest}`))
    console.log(chalk.gray(`     ${preview(item.content)}`))
    console.log(chalk.gray(`     ${when(item.timestamp)}  // TTL: ${timeLeft(item.expiresAt - Date.now())} remaining`))
    console.log()
  }

  if (items.some(i => i.type === 'contact')) {
    gray('// they go out the next time c0x0 send reaches that address, with c0x0 queue --send, or while c0x0 listen / c0x0 mcp / c0x0 web runs')
  }
  if (items.some(i => i.type !== 'contact' && !i.peer)) {
    gray('// replies on your own PINs go out while c0x0 listen / c0x0 mcp / c0x0 web runs')
  }
  if (items.some(i => i.type !== 'contact' && i.peer)) {
    gray('// replies on public PINs go out when they connect while c0x0 listen, c0x0 mcp or c0x0 web runs')
  }
  gray('// c0x0 queue --remove <id> takes one back, c0x0 queue --clear all of them')
}

// What `queue --json` gives for a queued message: no text and no address, so it can be logged or
// shown to whoever watches an agent. `tag` is the address's tag as `send --redact` prints it (for a
// reply on one of our PINs: that PIN's tag, as `listen --json --redact` prints it), so the two can
// be matched; `to` is the label given to the contact or PIN, if any.
function listed(item) {
  const times = { waiting_since: new Date(item.timestamp).toISOString(), expires_at: new Date(item.expiresAt).toISOString() }
  if (item.type === 'contact') {
    const contact = contactsStore.loadAll().find(c => c.theirNumber === item.theirNumber && c.theirPin === item.pin)
    return { id: shortId(item), to: labelText(contact?.label) || null, tag: addressTag(item.theirNumber, item.pin), type: 'contact', ...times }
  }
  const pin = pinsStore.findById(item.pinId)
  return { id: shortId(item), to: labelText(pin?.label) || null, tag: pin ? tagOf(`pin:${pin.value}`) : null, type: 'pin', ...times }
}

function printJson(value) {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n')
}

function clear({ json } = {}) {
  const n = queueStore.removeAll()
  gray(n ? `// removed ${n} queued message(s). they will not be sent` : '// no pending messages')
  if (json) printJson({ removed: n })
}

// By the id `c0x0 queue` shows (its start is enough when only one message has it): an id, not a
// position, so a message that went out meanwhile does not make another one go.
function removeOne(ref, { json } = {}) {
  const wanted = String(ref).trim().toLowerCase()
  const refused = line => {
    gray(line)
    if (json) printJson({ removed: 0 })
    process.exitCode = 1
  }
  if (!wanted) return refused('// --remove takes the id c0x0 queue shows')
  const matches = queueStore.loadAll().filter(i => String(i.id).toLowerCase().startsWith(wanted))
  if (matches.length !== 1) {
    return refused(matches.length ? `// ${matches.length} queued messages start with ${ref}. type more of the id` : `// not queued: ${ref} (it may have gone out already: c0x0 queue)`)
  }
  queueStore.removeAll(new Set([matches[0].id]))
  gray(`// removed ${shortId(matches[0])}. it will not be sent`)
  if (json) printJson({ removed: 1, id: shortId(matches[0]) })
}

// Open every address that has queued messages, through the same engine as `send`, and wait for
// them to go out. Our own PINs are not listened on.
// json: what arrives meanwhile is one object a line on stdout (as `listen --json`, its address a
// tag: `queue --json` prints no addresses), then the result (`"type":"result"`), always last.
async function sendQueued({ json = false } = {}) {
  const { openEngine, loadIdentity, nothingFoundLines, nothingFoundReason, close, onStop, showReceived, aboveSpinner, jsonOutput, TTL, RECEIPT_MS, WOKEN_TTL } = await import('./send.js')
  const out = json ? jsonOutput({ redact: true }) : null
  let ended = false
  const result = object => {
    ended = true
    out?.result(object)
  }
  if (!loadIdentity(gray)) {
    process.exitCode = 1
    return
  }
  const interrupted = onStop()
  queueStore.purgeExpired()
  const items = queueStore.loadAll().filter(i => i.type === 'contact')
  if (items.length === 0) {
    gray('// no pending messages')
    result({ sent: 0, remaining: 0, stopped: false, addresses: [] })
    return
  }
  const ids = new Set(items.map(i => i.id))
  const still = () => queueStore.loadAll().filter(i => ids.has(i.id)).length

  const started = Date.now()
  let deadline = started + TTL
  const spinner = ora({ text: chalk.gray(`sending ${items.length} queued message(s)...`), color: 'white', isSilent: json })
  spinner.start()
  const { engine, channel } = openEngine()
  showReceived(channel, (line, object) => {
    if (ended) return // the result is the last line; what came is kept all the same
    if (out) out.message(object)
    else aboveSpinner(spinner, line)
  })

  const addresses = new Map() // 'number/pin' → { number, pin, contactId }
  for (const item of items) addresses.set(`${item.theirNumber}/${item.pin}`, { number: item.theirNumber, pin: item.pin })
  for (const address of addresses.values()) {
    const contact = await engine.dispatch({ cmd: 'chat.start', theirNumber: address.number, theirPin: address.pin })
    address.contactId = contact?.id
    address.contact = contact
  }

  const refused = new Set()
  channel.on('event', event => {
    if ((event.event === 'peer.waiting' || event.event === 'peer.turned_away') && event.contactId) refused.add(event.contactId)
    // The engine woke a phone for what is waiting here (unless ZX0_PUSH=off): give it time to come.
    if (event.event === 'push.notified') {
      spinner.clear()
      gray('// woke a phone. waiting up to 45 s')
      deadline = Math.max(deadline, started + WOKEN_TTL)
    }
  })

  const connected = new Set()
  while (still() > 0 && Date.now() < deadline && !interrupted.code) {
    for (const { contactId } of addresses.values()) {
      if (contactId && !connected.has(contactId) && engine.isConnected({ contactId })) {
        connected.add(contactId)
        deadline = Math.max(deadline, Date.now() + RECEIPT_MS)
      }
    }
    const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000))
    spinner.text = chalk.gray(`sending ${items.length} queued message(s)... ${left} s left`)
    await sleep(200)
  }
  spinner.stop()

  const remaining = still()
  const left = queueStore.loadAll().filter(i => ids.has(i.id))
  const waiting = [...addresses.values()].filter(a => left.some(i => i.theirNumber === a.number && i.pin === a.pin))
  // Why, for each address something still waits for: as a line, and as a code (--json).
  const why = a => refused.has(a.contactId) && !connected.has(a.contactId) ? 'untrusted'
    : connected.has(a.contactId) ? 'no_receipt'
      : nothingFoundReason(engine, a.pin, a.contact)
  const summary = () => ({
    sent: items.length - remaining,
    remaining,
    stopped: Boolean(interrupted.code),
    addresses: waiting.map(a => ({
      to: labelText(a.contact?.label) || null,
      tag: addressTag(a.number, a.pin),
      waiting: left.filter(i => i.theirNumber === a.number && i.pin === a.pin).length,
      reason: interrupted.code ? 'stopped' : why(a)
    }))
  })
  // Stopped (Ctrl+C, SIGTERM, SIGHUP): what was not sent stays queued and goes later.
  if (interrupted.code) {
    gray(`// stopped. ${items.length - remaining} sent, ${remaining} stay queued (c0x0 queue)`)
    result(summary())
    return close(engine, interrupted.code)
  }
  gray(`// ${items.length - remaining} sent, ${remaining} still queued`)
  if (remaining > 0) {
    for (const a of waiting) {
      const reason = why(a)
      if (reason === 'untrusted') {
        gray(`// another device answered at ${a.number} / ${a.pin} and got nothing. check with them, then allow it in: c0x0 web`)
      } else if (reason === 'no_receipt') {
        gray(`// ${a.number} / ${a.pin} answered but has not confirmed yet. it stays queued until they do`)
      } else {
        gray(`// nobody answered at ${a.number} / ${a.pin}. what waits for them goes when they are back, while c0x0 listen runs`)
      }
    }
    for (const line of nothingFoundLines(engine, waiting[0]?.pin ?? '', waiting[0]?.contact)) gray(line)
  } else {
    await sleep(500) // their last frames (name, wake-up capability)
  }
  result(summary())
  return close(engine, 0)
}
