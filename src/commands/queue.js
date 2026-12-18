import chalk from 'chalk'
import ora from 'ora'
import * as queueStore from '../storage/queue.js'

const gray = line => console.log(chalk.gray(line))
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

export async function cmdQueue(opts = {}) {
  if (opts.send) return sendQueued()
  queueStore.purgeExpired()
  const items = queueStore.loadAll()

  if (items.length === 0) {
    gray('// no pending messages')
    return
  }

  console.log(chalk.gray(`// ${items.length} pending message(s)\n`))

  for (const item of items) {
    const time = new Date(item.timestamp).toLocaleString('ja-JP')
    const ttlHours = Math.max(0, Math.floor((item.expiresAt - Date.now()) / 3_600_000))
    const dest = item.type === 'contact'
      ? `${item.theirNumber} / ${item.pin}`
      : `pin:${item.pinId?.slice(0, 8)}…`

    console.log(chalk.white(`  → ${dest}`))
    console.log(chalk.gray(`     ${(item.content || '').slice(0, 60)}${(item.content || '').length > 60 ? '…' : ''}`))
    console.log(chalk.gray(`     ${time}  // TTL: ${ttlHours}h remaining`))
    console.log()
  }

  if (items.some(i => i.type === 'contact')) {
    gray('// they go out the next time c0x0 send reaches that address, with c0x0 queue --send, or while c0x0 mcp / 0x0 web runs')
  }
  if (items.some(i => i.type !== 'contact')) {
    gray('// replies on your own PINs go out while c0x0 mcp / 0x0 web runs')
  }
}

// Open every address that has queued messages, through the same engine as `send`, and wait for
// them to go out. Our own PINs are not listened on.
async function sendQueued() {
  const { openEngine, loadIdentityOrExit, nothingFoundLines, close, TTL, RECEIPT_MS, WOKEN_TTL } = await import('./send.js')
  loadIdentityOrExit()
  queueStore.purgeExpired()
  const items = queueStore.loadAll().filter(i => i.type === 'contact')
  if (items.length === 0) {
    gray('// no pending messages')
    return
  }
  const ids = new Set(items.map(i => i.id))
  const still = () => queueStore.loadAll().filter(i => ids.has(i.id)).length

  const started = Date.now()
  let deadline = started + TTL
  const spinner = ora({ text: chalk.gray(`sending ${items.length} queued message(s)...`), color: 'white' }).start()
  const { engine, channel } = openEngine()

  const addresses = new Map() // 'number/pin' → { number, pin, contactId }
  for (const item of items) addresses.set(`${item.theirNumber}/${item.pin}`, { number: item.theirNumber, pin: item.pin })
  for (const address of addresses.values()) {
    const contact = await engine.dispatch({ cmd: 'chat.start', theirNumber: address.number, theirPin: address.pin })
    address.contactId = contact?.id
  }

  const refused = new Set()
  channel.on('event', event => {
    if (event.event === 'peer.waiting' && event.contactId) refused.add(event.contactId)
    // The engine woke a phone for what is waiting here (ZX0_PUSH=on): give it time to come.
    if (event.event === 'push.notified') {
      spinner.clear()
      gray('// woke a phone. waiting up to 45 s')
      deadline = Math.max(deadline, started + WOKEN_TTL)
    }
  })

  const connected = new Set()
  while (still() > 0 && Date.now() < deadline) {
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
  gray(`// ${items.length - remaining} sent, ${remaining} still queued`)
  if (remaining > 0) {
    const left = [...addresses.values()].filter(a => queueStore.loadAll().some(i => ids.has(i.id) && i.theirNumber === a.number && i.pin === a.pin))
    for (const a of left) {
      if (refused.has(a.contactId) && !connected.has(a.contactId)) {
        gray(`// another device answered at ${a.number} / ${a.pin} and got nothing. check with them, then allow it in: 0x0 web`)
      }
    }
    for (const line of nothingFoundLines(engine, left[0]?.pin ?? '')) gray(line)
  } else {
    await sleep(500) // their last frames (name, wake-up capability)
  }
  return close(engine, 0)
}
