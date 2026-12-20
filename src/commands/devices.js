import chalk from 'chalk'
import { channelSecret } from '../core/channel.js'
import { labelText } from '../core/label.js'
import { NUMBER_RE, formatAddress } from '../core/uri.js'
import { localDateTime } from '../core/terminal-text.js'
import * as identityStore from '../storage/identity.js'
import * as pinsStore from '../storage/pins.js'
import * as contactsStore from '../storage/contacts.js'
import * as queueStore from '../storage/queue.js'
import * as trustStore from '../storage/trust.js'

const { CONSENT } = trustStore
const gray = line => console.log(chalk.gray(line))
const SHORT = 16

// `c0x0 devices`: what waits for the owner's decision, decided here as `c0x0 web` and the MCP
// set_consent tool decide it (src/web/api.js setConsent), through the same trust store:
// - on a direct PIN or an address I message, the device that was turned away (trust.js waiting):
//   allowed, it replaces the known one (how: 'owner'); denied, it stays out for good;
// - on a public PIN, a requester nobody decided about yet: allowed or denied, as in c0x0 web.
// For an owner without a browser, and for an AI under --owner-approves, which may not let anyone in.
// A running receiver (listen, mcp, web) reads the decision the next time that device connects:
// one turned away may try again after a minute (peer-gate.js).
export function waitingList() {
  const identity = identityStore.load()
  if (!identity) return null
  trustStore.assertReadable() // damaged: one line (bin/c0x0.js), not "nobody is waiting"
  const found = []
  for (const pin of pinsStore.getActive()) {
    const channelId = channelSecret(identity.number, pin.value).toString('hex')
    const where = { pin: pin.value, label: pin.label || '' }
    if (pin.type === 'lobby') {
      for (const r of trustStore.requesters(channelId)) {
        if (r.consent !== CONSENT.unknown) continue
        found.push({ kind: 'public_pin', ...where, key: r.key, channelId: `${channelId}:${r.key}`, pinId: pin.id })
      }
      continue
    }
    const device = trustStore.waiting(channelId)
    if (device) found.push({ kind: 'pin', ...where, key: device.key, first: device.first, at: device.at, channelId })
  }
  for (const contact of contactsStore.loadAll()) {
    if (!NUMBER_RE.test(contact.theirNumber ?? '')) continue // someone who wrote to my PIN, not an address
    const channelId = channelSecret(contact.theirNumber, contact.theirPin).toString('hex')
    const device = trustStore.waiting(channelId)
    if (device) found.push({ kind: 'contact', to: formatAddress(contact.theirNumber, contact.theirPin), label: contact.label || '', key: device.key, first: device.first, at: device.at, channelId })
  }
  return found
}

// As --json shows one: never anything the device said.
function view(entry) {
  return {
    kind: entry.kind,
    ...(entry.pin ? { pin: entry.pin } : { to: entry.to }),
    label: entry.label,
    key: entry.key,
    short_key: entry.key.slice(0, SHORT),
    first_contact: !!entry.first,
    ...(entry.at ? { last_seen: new Date(entry.at).toISOString() } : {})
  }
}

function requireInit(list) {
  if (list) return list
  gray('// not initialized. run: c0x0 init')
  process.exit(1)
}

export function cmdDevices({ json = false } = {}) {
  const list = requireInit(waitingList())
  if (json) {
    console.log(JSON.stringify({ waiting: list.map(view) }, null, 2))
    return
  }
  if (!list.length) {
    gray('// nobody is waiting for your decision')
    return
  }
  gray('// waiting for your decision')
  for (const entry of list) {
    const name = entry.label ? labelText(entry.label) : (entry.pin ?? entry.to)
    const where = entry.kind === 'contact' ? `to ${entry.to}` : entry.kind === 'public_pin' ? `public pin ${entry.pin}  requester` : `pin ${entry.pin}`
    const seen = entry.at ? `  seen ${localDateTime(entry.at)}` : ''
    console.log(`  ${chalk.white(entry.key.slice(0, SHORT))}  ${chalk.gray(`[${name}]  ${where}${seen}`)}`)
    if (entry.first) gray('    first contact: nobody is known there yet, and it did not prove it knows the PIN (an older 0x0 or web chat page, or someone else who found the address)')
    else if (entry.kind !== 'public_pin') gray('    another device than the known one')
  }
  gray('// let one in only after the person confirms through another channel than 0x0 that it is theirs')
  gray('// c0x0 devices allow <key>  — let it in        c0x0 devices deny <key>  — keep it out')
}

// The one entry `typed` stands for: 16 characters of the key as listed, or all 64.
function pick(typed) {
  const list = requireInit(waitingList())
  const ref = String(typed ?? '').trim().toLowerCase().replace(/…$/, '')
  if (!/^([0-9a-f]{16}|[0-9a-f]{64})$/.test(ref)) {
    gray('// type the key as c0x0 devices shows it (16 characters), or all 64')
    process.exit(1)
  }
  const matches = list.filter(entry => entry.key.startsWith(ref))
  if (!matches.length) {
    gray(`// nothing waits with key ${ref}. see: c0x0 devices`)
    process.exit(1)
  }
  if (matches.length > 1) {
    gray(`// ${ref} waits in ${matches.length} places. decide each in c0x0 web:`)
    for (const entry of matches) gray(`  ${entry.key}  ${entry.pin ? `pin ${entry.pin}` : `to ${entry.to}`}`)
    process.exit(1)
  }
  return matches[0]
}

function decide(entry, consent) {
  if (entry.kind === 'public_pin') {
    trustStore.set(entry.channelId, entry.key, consent)
    // As c0x0 web: what was written to them and waits in the outbox never goes out.
    if (consent === CONSENT.denied) {
      for (const item of queueStore.loadAll().filter(i => i.type === 'pin' && i.pinId === entry.pinId && i.peer === entry.key)) queueStore.remove(item.id)
    }
    return true
  }
  // Only if it is still the one waiting there: another device may have come meanwhile.
  return trustStore.decide(entry.channelId, entry.key, consent)
}

export function cmdDevicesAllow(typed) {
  const entry = pick(typed)
  const short = entry.key.slice(0, SHORT)
  if (!decide(entry, CONSENT.allowed)) {
    gray(`// not changed: ${short} no longer waits there (another device came, or it was decided meanwhile). see: c0x0 devices`)
    process.exit(1)
  }
  if (entry.kind === 'public_pin') {
    gray(`// let in: ${short} on public pin ${entry.pin}`)
    gray(`// to answer them: c0x0 approve ${short} "<message>"`)
    return
  }
  gray(`// let in: ${short} ${entry.kind === 'contact' ? `at ${entry.to}` : `on pin ${entry.pin}`}, instead of the device known there`)
  gray('// it gets in the next time it connects (within about a minute while c0x0 listen, mcp or web runs)')
}

export function cmdDevicesDeny(typed) {
  const entry = pick(typed)
  const short = entry.key.slice(0, SHORT)
  if (!decide(entry, CONSENT.denied)) {
    gray(`// not changed: ${short} no longer waits there. see: c0x0 devices`)
    process.exit(1)
  }
  gray(`// kept out: ${short} ${entry.kind === 'contact' ? `at ${entry.to}` : `on ${entry.kind === 'public_pin' ? 'public ' : ''}pin ${entry.pin}`}`)
}
