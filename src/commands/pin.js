import chalk from 'chalk'
import { generatePin } from '../core/pin.js'
import { EXPIRY_HINT, durationMs, parseExpiry } from '../core/expiry.js'
import { normalizePin } from '../core/uri.js'
import { ownAddress, MARK_LINE } from '../core/own-address.js'
import { localDateTime } from '../core/terminal-text.js'
import { LABEL_LINE, cleanLabel, labelText } from '../core/label.js'
import * as pinsStore from '../storage/pins.js'
import * as identityStore from '../storage/identity.js'
import * as messagesStore from '../storage/messages.js'
import * as peerNames from '../storage/peer-names.js'
import * as pushCaps from '../storage/push-caps.js'
import * as pushWoken from '../storage/push-woken.js'
import * as queueStore from '../storage/queue.js'
import * as seenIds from '../storage/seen-legacy.js'
import { isShortPin, shortPinsLine } from '../core/short-pins.js'

function requireInit() {
  const identity = identityStore.load()
  if (!identity) {
    console.log(chalk.gray('// not initialized. run: c0x0 init'))
    process.exit(1)
  }
  return identity
}

// True when --expires is something a PIN can live by: once, none, or 24h / 7d / 2w from 1h up to
// MAX_EXPIRY. Anything else used to be stored as is, and the PIN then never expired (or, with 0h,
// was dead before it was shared). Longer is refused, as by parseExpiry for the web UI and the MCP
// tool, rather than cut to 52w: the line people see says "up to 52w".
export function validExpiry(expires, once = false) {
  if (once || expires === undefined || expires === 'once' || expires === 'none') return true
  return durationMs(expires) !== null
}

// What `pin new` and `setup` say when validExpiry refuses --expires.
export const EXPIRES_LINE = `// --expires takes once, none, or ${EXPIRY_HINT}`

// The line `pin new` and `setup` stop with when their options cannot make a PIN, or null. --once
// next to a duration used to drop the duration without a word.
export function pinOptionsLine({ label, expires, once } = {}) {
  if (once && expires !== undefined && expires !== 'once') return '// --once or --expires, not both'
  if (!validExpiry(expires, once)) return EXPIRES_LINE
  if (cleanLabel(label) === null) return LABEL_LINE
  return null
}

// What the web UI and MCP engine forget with a revoked or rotated PIN (clearPinQueue in
// src/web/api.js): its queue, the ids already seen, the names people gave and the ways to wake
// their phones. The history stays, as in the apps.
function forgetPinState(pinId) {
  queueStore.removeByPinId(pinId)
  for (const kind of ['pin', 'lobby']) {
    seenIds.dropPrefix(`${kind}:${pinId}:`)
    peerNames.dropPrefix(`${kind}:${pinId}:`)
  }
  pushCaps.dropPrefix(`pin:${pinId}:`)
  pushWoken.forget(`pin:${pinId}:`)
}

const publicTag = pin => (pin.type === 'lobby' ? chalk.gray('  public') : '')
// An older PIN shorter than 16 characters (short-pins.js); shown by pin list and whoami.
export const shortTag = pin => (isShortPin(pin) ? chalk.gray('  short') : '')

// Creates and stores a PIN; shared by `pin new` and `setup`.
export function createPin({ label = '', expires, once, lobby = false } = {}) {
  const { expiry, expiresAt } = parseExpiry(expires, once)
  return pinsStore.create({ value: generatePin(), label: cleanLabel(label) ?? '', expiry, expiresAt, type: lobby ? 'lobby' : 'direct' })
}

export async function cmdPinNew(opts = {}) {
  const identity = requireInit()

  const problem = pinOptionsLine(opts)
  if (problem) {
    console.log(chalk.gray(problem))
    process.exit(1)
  }

  const pin = createPin(opts)

  console.log(chalk.gray('// new pin created'))
  console.log()
  console.log(chalk.gray('pin     ') + chalk.hex('#aaaaaa')(pin.value))
  console.log(chalk.gray('address ') + chalk.white(ownAddress(identity.number, pin.value)))
  if (pin.label) console.log(chalk.gray('label   ') + chalk.white(labelText(pin.label)))
  if (pin.type === 'lobby') console.log(chalk.gray('type    public'))
  if (pin.expiry !== 'none') console.log(chalk.gray('expiry  ') + chalk.gray(pin.expiry))
  if (pin.expiresAt) console.log(chalk.gray('expires ') + chalk.gray(localDateTime(pin.expiresAt)))
  if (ownAddress(identity.number, pin.value).includes('/a?r#')) console.log(chalk.gray(MARK_LINE))
}

export async function cmdPinList() {
  const identity = requireInit()

  const pins = pinsStore.getActive()
  if (pins.length === 0) {
    console.log(chalk.gray('// no active pins'))
    return
  }

  console.log(chalk.gray('// pins'))
  console.log()
  for (const pin of pins) {
    const label = pin.label ? chalk.white(labelText(pin.label)) : chalk.gray('(no label)')
    const expiry = pin.expiry !== 'none' ? chalk.gray(` [${pin.expiry}]`) : ''
    console.log(`  ${chalk.hex('#aaaaaa')(pin.value.padEnd(6))}  ${label}${expiry}${publicTag(pin)}${shortTag(pin)}`)
    console.log(chalk.gray(`  ${ownAddress(identity.number, pin.value)}`))
  }
  const short = shortPinsLine(pins)
  if (short) {
    console.log()
    console.log(chalk.gray(short))
  }
}

// A PIN as typed, made comparable (upper case, full-width), as an address takes it.
const typedPin = value => normalizePin(value) || value

export async function cmdPinRotate(typed) {
  const identity = requireInit()
  const pinValue = typedPin(typed)

  const pin = pinsStore.findByValue(pinValue)
  if (!pin) {
    console.log(chalk.gray(`// pin ${pinValue} not found`))
    process.exit(1)
  }

  const newValue = generatePin()
  forgetPinState(pin.id)
  pinsStore.rotate(pin.id, newValue)

  console.log(chalk.gray('// pin rotated'))
  console.log(chalk.gray('old  ') + chalk.gray(pinValue))
  console.log(chalk.gray('new  ') + chalk.hex('#aaaaaa')(newValue))
  // The new value starts a new conversation, as in the apps; the old one is not moved over.
  if (messagesStore.hasHistory(pinValue)) {
    console.log(chalk.gray(`// earlier messages stay with the old pin: c0x0 read ${pinValue}`))
  }
  console.log()
  console.log(chalk.gray('// share the new address with your contact to continue'))
  console.log(chalk.white(ownAddress(identity.number, newValue)))
}

export async function cmdPinRevoke(typed) {
  requireInit()
  const pinValue = typedPin(typed)

  const pin = pinsStore.findByValue(pinValue)
  if (!pin) {
    console.log(chalk.gray(`// pin ${pinValue} not found`))
    process.exit(1)
  }

  forgetPinState(pin.id)
  pinsStore.revoke(pin.id)
  console.log(chalk.gray(`// pin ${pinValue} revoked`))
}

export async function cmdPinInfo(typed) {
  const identity = requireInit()
  const pinValue = typedPin(typed)

  const pin = pinsStore.findByValue(pinValue)
  if (!pin) {
    console.log(chalk.gray(`// pin ${pinValue} not found`))
    process.exit(1)
  }

  console.log(chalk.gray('// pin_info'))
  console.log()
  console.log(chalk.gray('value    ') + chalk.hex('#aaaaaa')(pin.value))
  console.log(chalk.gray('address  ') + chalk.white(ownAddress(identity.number, pin.value)))
  console.log(chalk.gray('label    ') + chalk.white(labelText(pin.label) || '(none)'))
  console.log(chalk.gray('type     ') + chalk.gray(pin.type === 'lobby' ? 'public' : 'direct'))
  console.log(chalk.gray('expiry   ') + chalk.gray(pin.expiry))
  if (pin.expiresAt) {
    console.log(chalk.gray('expires  ') + chalk.gray(localDateTime(pin.expiresAt)))
  }
  console.log(chalk.gray('created  ') + chalk.gray(localDateTime(pin.createdAt)))
  console.log(chalk.gray('active   ') + chalk.gray(String(pin.isActive)))
}
