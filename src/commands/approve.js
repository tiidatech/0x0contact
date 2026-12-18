import chalk from 'chalk'
import ora from 'ora'
import { createSwarm } from '../core/swarm.js'
import { channelSecret } from '../core/channel.js'
import { pinProof } from '../core/pin-proof.js'
import { resolveRequesterRef } from '../core/contact-ref.js'
import { NO_UDP_LINES } from '../core/network-check.js'
import { createMessage, createPinMigrate } from '../core/message.js'
import { generatePin } from '../core/pin.js'
import * as identityStore from '../storage/identity.js'
import * as pinsStore from '../storage/pins.js'
import * as messagesStore from '../storage/messages.js'

const TTL = 30_000 // 30秒で接続タイムアウト

export async function cmdApprove(shortKey, message) {
  const identity = identityStore.load()
  if (!identity) {
    console.log(chalk.gray('// not initialized. run: 0x0 init'))
    process.exit(1)
  }

  // The one requester this key stands for, over all public PINs.
  const threads = pinsStore.getActive().filter(p => p.type === 'lobby')
    .flatMap(pin => messagesStore.listLobbyThreads(pin.value).map(t => ({ ...t, pin })))
  const found = resolveRequesterRef(threads, shortKey)

  if (found.status === 'ambiguous') {
    console.log(chalk.gray(`// ${found.matches.length} requests start with ${shortKey}. type more of the key:`))
    for (const t of found.matches) console.log(chalk.gray(`  ${t.pubKeyHex}  pin: ${t.pin.value}`))
    process.exit(1)
  }
  if (found.status !== 'one') {
    console.log(chalk.gray(`// request not found: ${shortKey}`))
    console.log(chalk.gray('// run "0x0 requests" to see pending requests'))
    process.exit(1)
  }

  const targetPin = found.thread.pin
  const spinner = ora({
    text: chalk.gray(`waiting for peer ${found.thread.pubKeyHex}…`),
    color: 'white'
  }).start()

  const topic = channelSecret(identity.number, targetPin.value)
  const swarm = createSwarm(topic, pinProof(identity.number, targetPin.value), { own: true })
  let approved = false

  swarm.join(topic, { server: true, client: true })

  swarm.on('connection', async (conn) => {
    conn.on('error', () => {})
    const pubKeyHex = conn.remotePublicKey?.toString('hex') ?? null
    if (approved || !pubKeyHex || !found.matches(pubKeyHex)) return
    approved = true

    spinner.stop()

    // 専用 PIN を生成して pin_migrate を送信
    const newPinValue = generatePin(targetPin.value.length)
    const newPin = pinsStore.create({ value: newPinValue, label: '', expiry: 'none', expiresAt: null, type: 'direct' })
    conn.sendProof?.()
    conn.write(createPinMigrate(identity.number, newPinValue))

    // 承認メッセージを送信
    conn.write(createMessage(message))

    const shortPub = pubKeyHex.slice(0, 16)
    messagesStore.append(targetPin.value, {
      from: identity.number, content: message, isMine: true, pubKeyHex: shortPub
    })

    console.log(chalk.gray(`// approved: ${shortPub}…`))
    console.log(chalk.gray(`// new direct pin created: ${newPinValue}`))
    console.log(chalk.gray(`// message sent: ${message}`))

    await swarm.destroy()
    process.exit(0)
  })

  setTimeout(async () => {
    if (!approved) {
      spinner.stop()
      if (swarm.network.state() === 'no_reply') for (const line of NO_UDP_LINES) console.log(chalk.gray(line))
      else console.log(chalk.gray('// peer offline. try again when they come online.'))
      await swarm.destroy()
      process.exit(0)
    }
  }, TTL)
}
