import chalk from 'chalk'
import * as identityStore from '../storage/identity.js'
import * as pinsStore from '../storage/pins.js'
import * as messagesStore from '../storage/messages.js'
import { peerLabel, requesterConsents, requesterName } from './read.js'
import { printable } from '../core/terminal-text.js'
import { labelText } from '../core/label.js'

export async function cmdRequests() {
  const identity = identityStore.load()
  if (!identity) {
    console.log(chalk.gray('// not initialized. run: c0x0 init'))
    process.exit(1)
  }

  const lobbyPins = pinsStore.getActive().filter(p => p.type === 'lobby')

  if (lobbyPins.length === 0) {
    console.log(chalk.gray('// no public pins. create one with: c0x0 pin new --public'))
    return
  }

  let totalRequests = 0

  for (const pin of lobbyPins) {
    const threads = messagesStore.listLobbyThreads(pin.value)
    const label = pin.label ? `[${labelText(pin.label)}]` : `[${pin.value}]`
    const consents = requesterConsents(identity.number, pin.value)

    console.log(chalk.white(`${label}  ${threads.length} request(s)`))

    for (const t of threads) {
      const msgs = messagesStore.list(pin.value, 1000, t.pubKeyHex)
      // Replied: I let them in, or wrote in their thread. They stay listed (the whole thread is
      // `c0x0 read <pin>`), marked so the ones still waiting stand out.
      // Removed (denied): kept out from then on, as `read` marks them.
      const removed = consents.get(t.pubKeyHex) === 'denied'
      const replied = !removed && (consents.get(t.pubKeyHex) === 'allowed' || msgs.some(m => m.isMine))
      const entry = requesterName(pin, t.pubKeyHex)
      const name = entry ? `  ${peerLabel(entry)}` : ''
      const time = t.latest ? new Date(t.latest.timestamp).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' }) : ''
      const text = t.latest ? printable(t.latest.content ?? `file: ${t.latest.filename || 'file'}`, { oneLine: true }) : ''
      const preview = t.latest ? (t.latest.isMine ? 'you: ' : '') + text.slice(0, 50) : '(no message)'
      const count = `${msgs.length} message${msgs.length === 1 ? '' : 's'}`
      console.log(chalk.gray(`  ${t.pubKeyHex}…${name}  ${count}${removed ? '  removed' : replied ? '  replied' : ''}  [${time}] ${preview}`))
      totalRequests++
    }

    if (threads.length === 0) {
      console.log(chalk.gray('  // no requests yet'))
    }
    console.log()
  }

  if (totalRequests > 0) {
    console.log(chalk.gray(`// to approve a request, reply to it:`))
    console.log(chalk.gray(`// c0x0 approve <shortKey> "<message>"`))
  }
}
