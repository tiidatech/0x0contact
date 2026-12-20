import chalk from 'chalk'
import { channelSecret } from '../core/channel.js'
import { resolveContactRef } from '../core/contact-ref.js'
import { deviceCode } from '../core/peer-name.js'
import { printable } from '../core/terminal-text.js'
import { labelText } from '../core/label.js'
import { NUMBER_RE, PIN_RE, parseAddress } from '../core/uri.js'
import * as contactsStore from '../storage/contacts.js'
import * as identityStore from '../storage/identity.js'
import * as pinsStore from '../storage/pins.js'
import * as messagesStore from '../storage/messages.js'
import * as peerNames from '../storage/peer-names.js'
import * as trustStore from '../storage/trust.js'

// `NUMBER/PIN`, the part of an address after the #, typed on its own.
const BARE_ADDRESS_RE = /^(0x0-\d{3}-\d{4}-\d{4})\/([0-9a-f]{4,16})$/

// How the other side is shown: the name they gave themselves with their device's code (never
// the name alone: it proves nothing, docs/adr/0017), or `them`.
export function peerLabel(entry) {
  return entry?.name ? `~${entry.name} (${deviceCode(entry.key)})` : 'them'
}

// The name a public PIN requester gave, by the first 16 hex characters of their key.
export function requesterName(pin, shortKey) {
  if (!pin.id || !pin.valueHash) return null
  return peerNames.entry(`lobby:${pin.id}:${pin.valueHash}:${shortKey}`, shortKey)
}

// What I decided about each requester on a public PIN: shortKey → consent.
export function requesterConsents(number, pinValue) {
  const channelId = channelSecret(number, pinValue).toString('hex')
  const out = new Map()
  for (const { key, consent } of trustStore.requesters(channelId)) out.set(key.slice(0, 16), consent)
  return out
}

// In time order, as MCP read_messages gives them: a message of mine that waited in the queue is
// kept when it went out, with the time it was written.
const byTime = msgs => [...msgs].sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0))

function printMessages(msgs, who = 'them') {
  msgs = byTime(msgs)
  if (msgs.length === 0) {
    console.log(chalk.gray('  (no messages)'))
    return
  }
  for (const msg of msgs) {
    const time = new Date(msg.timestamp).toLocaleTimeString('ja-JP', {
      hour: '2-digit', minute: '2-digit'
    })
    const text = printable(msg.content ?? `file: ${msg.filename || 'file'}`, { block: true })
    if (msg.isMine) {
      console.log(chalk.gray(`[${time}]`) + chalk.gray(' you: ') + chalk.white(text))
    } else {
      console.log(chalk.gray(`[${time}]`) + chalk.gray(` ${who}: `) + chalk.hex('#aaaaaa')(text))
    }
  }
}

function consentWord(consent) {
  if (consent === 'allowed') return 'approved'
  if (consent === 'denied') return 'removed'
  return 'not approved yet'
}

// One of my PINs, or the history left under a PIN value that is no longer active.
function showPin(identity, pin, { active, json }) {
  const isPublic = pin.type === 'lobby'

  if (json) {
    console.log(JSON.stringify(isPublic ? messagesStore.listLobby(pin.value) : byTime(messagesStore.list(pin.value)), null, 2))
    return
  }

  const label = pin.label ? `  label: ${labelText(pin.label)}` : ''
  console.log(chalk.gray(`// pin: ${pin.value}${label}${isPublic ? '  (public)' : ''}`))
  if (!active) console.log(chalk.gray('// this pin is no longer active'))
  console.log(chalk.gray('─'.repeat(50)))

  if (!isPublic) {
    const entry = pin.id && pin.valueHash ? peerNames.entry(`pin:${pin.id}:${pin.valueHash}`) : null
    printMessages(messagesStore.list(pin.value), peerLabel(entry))
    return
  }

  // A public PIN is one chat per person (docs/adr/0013), so each is shown on its own.
  const threads = messagesStore.listLobbyThreads(pin.value)
  if (threads.length === 0) {
    console.log(chalk.gray('  (no messages)'))
    return
  }
  const consents = requesterConsents(identity.number, pin.value)
  threads.forEach((t, i) => {
    const entry = requesterName(pin, t.pubKeyHex)
    const name = entry ? `  ${peerLabel(entry)}` : ''
    if (i > 0) console.log()
    console.log(chalk.gray(`// ${t.pubKeyHex}…${name}  ${consentWord(consents.get(t.pubKeyHex))}`))
    printMessages(messagesStore.list(pin.value, 1000, t.pubKeyHex), peerLabel(entry))
  })
}

function showContact(contact, { json }) {
  const msgs = messagesStore.listContact(contact.id)
  if (json) {
    // `from` is only the sender's number; `address` is theirs as `c0x0 send` takes it (what
    // `listen --json` calls `from`).
    const address = `${contact.theirNumber}/${contact.theirPin}`
    console.log(JSON.stringify(byTime(msgs).map(m => ({ ...m, address })), null, 2))
    return
  }
  const label = contact.label ? `  label: ${labelText(contact.label)}` : ''
  console.log(chalk.gray(`// contact: ${contact.theirNumber}/${contact.theirPin}${label}`))
  console.log(chalk.gray('─'.repeat(50)))
  printMessages(msgs, peerLabel(peerNames.entry(`contact:${contact.id}`)))
}

function notFound(text) {
  console.log(chalk.gray(text))
  process.exitCode = 1
}

// `read <my pin>`, `read <address>` / `read <number> <pin>` (my conversation with that address,
// or my own PIN when the number is mine), or `read <contact id>`.
export async function cmdRead(ref, second, { json = false } = {}) {
  const identity = identityStore.load()
  if (!identity) {
    console.log(chalk.gray('// not initialized. run: c0x0 init'))
    process.exit(1)
  }

  const typed = typeof ref === 'string' ? ref.trim() : ''
  const bare = BARE_ADDRESS_RE.exec(typed)
  const address = second !== undefined
    ? { number: typed, pin: String(second).trim() }
    : parseAddress(typed) || (bare && { number: bare[1], pin: bare[2] })

  if (address) {
    if (!NUMBER_RE.test(address.number) || !PIN_RE.test(address.pin)) {
      return notFound('// usage: read <pin>, read <address>, read <number> <pin> or read <contact id>')
    }
    if (address.number !== identity.number) {
      const contact = contactsStore.loadAll().find(c => c.theirNumber === address.number && c.theirPin === address.pin)
      if (!contact) return notFound(`// no conversation with ${address.number}/${address.pin}`)
      return showContact(contact, { json })
    }
  }
  const pinValue = address ? address.pin : typed

  const active = pinsStore.findByValue(pinValue)
  if (active) return showPin(identity, active, { active: true, json })

  // A PIN that was revoked, expired or used up keeps its history, as in the apps; so does the
  // old value of a rotated PIN, which `pin rotate` printed (pins.json keeps only the new one).
  const old = pinsStore.loadAll().filter(p => p.value === pinValue).pop()
  if (old) return showPin(identity, old, { active: false, json })
  if (PIN_RE.test(pinValue) && messagesStore.hasHistory(pinValue)) {
    const type = messagesStore.listLobbyThreads(pinValue).length ? 'lobby' : 'direct'
    return showPin(identity, { value: pinValue, type }, { active: false, json })
  }

  if (!address) {
    const found = resolveContactRef(contactsStore.loadAll(), typed)
    if (found.status === 'one') return showContact(found.contact, { json })
    if (found.status === 'ambiguous') {
      console.log(chalk.gray(`// ${found.matches.length} contacts start with ${typed}. type more of the id:`))
      for (const c of found.matches) console.log(chalk.gray(`${c.id}  ${c.theirNumber}/${c.theirPin}${c.label ? `  [${labelText(c.label)}]` : ''}`))
      process.exitCode = 1
      return
    }
  }

  notFound(`// pin ${pinValue} not found or inactive`)
}
