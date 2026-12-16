import chalk from 'chalk'
import { channelSecret } from '../core/channel.js'
import { resolveContactRef } from '../core/contact-ref.js'
import { parseAddress } from '../core/uri.js'
import * as contactsStore from '../storage/contacts.js'
import * as identityStore from '../storage/identity.js'
import * as messagesStore from '../storage/messages.js'
import * as trustStore from '../storage/trust.js'

function log(msg) {
  console.log(chalk.gray(msg))
}

function formatContact(c) {
  const short = c.id.slice(0, 8)
  const label = c.label ? `  [${c.label}]` : ''
  const key = c.peerPublicKey ? `  key:${c.peerPublicKey.slice(0, 8)}…` : ''
  return `${short}  ${c.theirNumber}/${c.theirPin}${label}${key}`
}

// Accepts https://0x0.contact/a#<number>/<pin>, the older 0x0://<number>/<pin>, or <number> <pin>.
export function cmdContactAdd(addressOrNumber, pin, opts = {}) {
  const parsed = parseAddress(addressOrNumber)
  const theirNumber = parsed ? parsed.number : addressOrNumber
  const theirPin = parsed ? parsed.pin : pin

  if (!theirNumber || !theirPin) {
    log('// usage: contact add <address> or contact add <number> <pin>')
    return
  }

  const contact = contactsStore.create({
    theirNumber,
    theirPin,
    label: opts.label || ''
  })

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
    for (const c of found.matches) log(`${c.id}  ${c.theirNumber}/${c.theirPin}${c.label ? `  [${c.label}]` : ''}`)
  } else {
    log(`// not found: ${ref}`)
  }
  process.exitCode = 1
  return null
}

export function cmdContactLabel(id, label) {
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
  // A record of my own address (`chat` makes one) shares its channel with my PIN.
  if (contact.theirNumber !== identityStore.load()?.number) {
    trustStore.forget(channelSecret(contact.theirNumber, contact.theirPin).toString('hex'))
  }
  log(`// removed: ${contact.id.slice(0, 8)}`)
}
