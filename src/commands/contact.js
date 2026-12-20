import chalk from 'chalk'
import { channelSecret } from '../core/channel.js'
import { resolveContactRef } from '../core/contact-ref.js'
import { LABEL_LINE, cleanLabel, labelText } from '../core/label.js'
import { NUMBER_RE, PIN_RE, normalizeNumber, normalizePin, parseAddress } from '../core/uri.js'
import * as contactsStore from '../storage/contacts.js'
import * as identityStore from '../storage/identity.js'
import * as messagesStore from '../storage/messages.js'
import * as queueStore from '../storage/queue.js'
import * as trustStore from '../storage/trust.js'

function log(msg) {
  console.log(chalk.gray(msg))
}

function formatContact(c) {
  const short = c.id.slice(0, 8)
  const label = c.label ? `  [${labelText(c.label)}]` : ''
  const key = c.peerPublicKey ? `  key:${c.peerPublicKey.slice(0, 8)}…` : ''
  // `listen` keeps whoever wrote to one of my PINs without knowing their number; theirPin is
  // then my own PIN, which read as if it were their address.
  const where = c.theirNumber === 'unknown' ? `(wrote to your pin ${c.theirPin})` : `${c.theirNumber}/${c.theirPin}`
  return `${short}  ${where}${label}${key}`
}

// Accepts https://0x0.contact/a#<number>/<pin>, the older 0x0://<number>/<pin>, or <number> <pin>.
export function cmdContactAdd(addressOrNumber, pin, opts = {}) {
  const parsed = parseAddress(addressOrNumber)
  // Taken as the apps take it (full-width, spaces, upper case), as in send and chat.
  const theirNumber = parsed ? parsed.number : normalizeNumber(addressOrNumber)
  const theirPin = parsed ? parsed.pin : normalizePin(pin)

  if (!theirNumber || !theirPin) {
    log('// usage: contact add <address> or contact add <number> <pin>')
    process.exitCode = 1
    return
  }
  // As the engine checks before it connects: nobody could ever be reached at anything else.
  if (!NUMBER_RE.test(theirNumber) || !PIN_RE.test(theirPin)) {
    log(`// not saved: ${pin === undefined ? addressOrNumber : `${addressOrNumber} / ${pin}`} is not an address`)
    process.exitCode = 1
    return
  }

  const label = cleanLabel(opts.label)
  if (label === null) {
    log(LABEL_LINE)
    process.exitCode = 1
    return
  }

  // As send refuses it: nothing of ours answers on our own number, so it could never be reached.
  if (theirNumber === identityStore.load()?.number) {
    log('// not saved: that is your own address')
    process.exitCode = 1
    return
  }

  let contact = contactsStore.create({
    theirNumber,
    theirPin,
    label
  })
  // Whether the link carries the public relays mark (core/uri.js).
  if (parsed?.relays !== undefined) contact = contactsStore.updateRelays(contact.id, parsed.relays) ?? contact

  log(`// saved: ${formatContact(contact)}`)
}

export function cmdContactList() {
  const contacts = contactsStore.loadAll()
  if (contacts.length === 0) {
    log('// no contacts')
    return
  }

  log(`// ${contacts.length} contact${contacts.length === 1 ? '' : 's'}`)
  for (const c of contacts) {
    log(formatContact(c))
  }
}

// The one contact a typed (short) id stands for, or null after saying why not.
function pickContact(ref) {
  const found = resolveContactRef(contactsStore.loadAll(), ref)
  if (found.status === 'one') return found.contact
  if (found.status === 'ambiguous') {
    log(`// ${found.matches.length} contacts start with ${ref}. type more of the id:`)
    for (const c of found.matches) log(`${c.id}  ${c.theirNumber}/${c.theirPin}${c.label ? `  [${labelText(c.label)}]` : ''}`)
  } else {
    log(`// not found: ${ref}`)
  }
  process.exitCode = 1
  return null
}

export function cmdContactLabel(id, given) {
  const label = cleanLabel(given)
  if (label === null) {
    log(LABEL_LINE)
    process.exitCode = 1
    return
  }
  const contact = pickContact(id)
  if (!contact) return
  contactsStore.updateLabel(contact.id, label)
  log(`// updated: ${contact.id.slice(0, 8)}  label → ${label}`)
}

export function cmdContactRemove(id) {
  const contact = pickContact(id)
  if (!contact) return
  contactsStore.remove(contact.id)
  messagesStore.removeContact(contact.id)
  // What still waits for them goes with them: nothing goes out to someone removed.
  const dropped = queueStore.removeContact(contact.theirNumber, contact.theirPin)
  // A record of my own address (`chat` makes one) shares its channel with my PIN.
  if (contact.theirNumber !== identityStore.load()?.number) {
    trustStore.forget(channelSecret(contact.theirNumber, contact.theirPin).toString('hex'))
  }
  log(`// removed: ${contact.id.slice(0, 8)}${dropped ? `, and ${dropped} queued message(s) to them` : ''}`)
}
