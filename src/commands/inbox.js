import chalk from 'chalk'
import * as identityStore from '../storage/identity.js'
import * as pinsStore from '../storage/pins.js'
import * as messagesStore from '../storage/messages.js'
import * as contactsStore from '../storage/contacts.js'
import { printable } from '../core/terminal-text.js'
import { labelText } from '../core/label.js'

function formatTime(ts) {
  const d = new Date(ts)
  const now = new Date()
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })
  }
  const yesterday = new Date(now)
  yesterday.setDate(yesterday.getDate() - 1)
  if (d.toDateString() === yesterday.toDateString()) return '昨日'
  return d.toLocaleDateString('ja-JP', { month: 'numeric', day: 'numeric' })
}

// Columns a character takes in a terminal: East Asian wide and fullwidth characters and emoji
// take two, joiners and variation selectors none. padEnd counts UTF-16 units, so a label such as
// `仕事 🚀` pushed the rest of the line out of place.
function charWidth(cp) {
  if (cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0x300 && cp <= 0x36f)) return 0
  if ((cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe4f) || (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1faff) || (cp >= 0x20000 && cp <= 0x3fffd)) return 2
  return 1
}

export function displayWidth(text) {
  let width = 0
  for (const ch of String(text)) width += charWidth(ch.codePointAt(0))
  return width
}

export function padWidth(text, width) {
  return text + ' '.repeat(Math.max(0, width - displayWidth(text)))
}

// What a PIN holds: a direct PIN one chat, a public PIN one per person who wrote (ADR 0013).
function summary(pin) {
  if (pin.type !== 'lobby') {
    const msgs = messagesStore.list(pin.value)
    return { type: 'direct', count: msgs.length, latest: msgs[msgs.length - 1] || null }
  }
  const threads = messagesStore.listLobbyThreads(pin.value)
  let count = 0
  let latest = null
  for (const t of threads) {
    count += t.count
    if (t.latest && (!latest || t.latest.timestamp >= latest.timestamp)) latest = { ...t.latest, pubKeyHex: t.latest.pubKeyHex || t.pubKeyHex }
  }
  return { type: 'public', count, latest, requests: threads.length }
}

// The conversations with addresses I wrote to (their replies are there, not on a PIN of mine),
// latest first. Only those with messages; `listen` keeps people who wrote to my PINs as contacts
// with an unknown number, and their messages are on that PIN.
function contactSummaries() {
  return contactsStore.loadAll()
    .filter(c => c.theirNumber !== 'unknown')
    .map(contact => {
      const msgs = messagesStore.listContact(contact.id, Infinity)
      return { contact, count: msgs.length, latest: msgs[msgs.length - 1] || null }
    })
    .filter(s => s.count > 0)
    .sort((a, b) => b.latest.timestamp - a.latest.timestamp)
}

function previewOf(latest, max) {
  const text = printable(latest.content ?? `file: ${latest.filename || 'file'}`, { oneLine: true })
  return (latest.isMine ? 'you: ' : '') + text.slice(0, max) + (text.length > max ? '…' : '')
}

export async function cmdInbox({ json = false } = {}) {
  const identity = identityStore.load()
  if (!identity) {
    console.log(chalk.gray('// not initialized. run: c0x0 init'))
    process.exit(1)
  }

  const pins = pinsStore.getActive()

  if (json) {
    const result = pins.map(pin => {
      const s = summary(pin)
      return {
        pin: pin.value, label: pin.label, type: s.type, messageCount: s.count, latest: s.latest,
        ...(s.type === 'public' ? { requests: s.requests } : {})
      }
    })
    // Still one list, so what read it before reads it the same: conversations with contacts come
    // after the PINs, as type "contact" (no `pin`; read one with c0x0 read <address>).
    for (const { contact, count, latest } of contactSummaries()) {
      result.push({
        type: 'contact', contact: contact.id, address: `${contact.theirNumber}/${contact.theirPin}`,
        label: contact.label || '', messageCount: count, latest
      })
    }
    console.log(JSON.stringify(result, null, 2))
    return
  }

  console.log(chalk.gray('// my_number'))
  console.log(chalk.white(identity.number))
  console.log()
  console.log(chalk.gray('// inbox  (n) = messages kept on that pin'))
  console.log(chalk.gray('─'.repeat(52)))

  if (pins.length === 0) {
    console.log(chalk.gray('  (empty)  run: c0x0 pin new --label "someone"'))
  }

  for (const pin of pins) {
    const { type, count, latest, requests } = summary(pin)

    const label = padWidth(labelText(pin.label), 14)
    const text = latest ? printable(latest.content ?? `file: ${latest.filename || 'file'}`, { oneLine: true }) : ''
    const preview = latest
      ? (latest.isMine ? 'you: ' : '') + text.slice(0, 38) + (text.length > 38 ? '…' : '')
      : '(no messages)'
    const time = latest ? formatTime(latest.timestamp) : ''
    const badge = `(${count})`.padEnd(5)
    const tag = type === 'public' ? `public, ${requests} ${requests === 1 ? 'person' : 'people'}  ` : ''

    console.log(
      `  ${chalk.hex('#aaaaaa')(pin.value.padEnd(6))}` +
      `  ${chalk.white(label)}` +
      `  ${count > 0 ? chalk.white(badge) : chalk.gray(badge)}` +
      `  ${chalk.gray(tag + preview.slice(0, 44))}` +
      (time ? `  ${chalk.gray(time)}` : '')
    )
  }
  // Replies from the addresses I wrote to are with them, not on a PIN: listed so that they are found.
  const contacts = contactSummaries()
  if (!contacts.length) return
  console.log()
  console.log(chalk.gray('// contacts  (n) = messages with them'))
  console.log(chalk.gray('─'.repeat(52)))
  for (const { contact, count, latest } of contacts) {
    // Padded when empty too, as the PIN rows: the counts stay in one column.
    const label = `  ${chalk.white(padWidth(labelText(contact.label), 14))}`
    console.log(
      `  ${chalk.hex('#aaaaaa')(`${contact.theirNumber}/${contact.theirPin}`)}${label}` +
      `  ${chalk.white(`(${count})`.padEnd(5))}` +
      `  ${chalk.gray(previewOf(latest, 38))}` +
      `  ${chalk.gray(formatTime(latest.timestamp))}`
    )
  }
  console.log(chalk.gray('// read one: c0x0 read <number>/<pin>'))
}
