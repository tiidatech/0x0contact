import chalk from 'chalk'
import ora from 'ora'
import { createSwarm } from '../core/swarm.js'
import { channelSecret } from '../core/channel.js'
import { createMessage } from '../core/message.js'
import * as identityStore from '../storage/identity.js'
import * as messagesStore from '../storage/messages.js'
import * as pinsStore from '../storage/pins.js'
import * as queueStore from '../storage/queue.js'

const TTL = 10_000 // 10秒で接続タイムアウト
const FLUSH_TIMEOUT = 3_000

export async function cmdSend(theirNumber, pin, content) {
  const identity = identityStore.load()
  if (!identity) {
    console.log(chalk.gray('// not initialized. run: 0x0 init'))
    process.exit(1)
  }

  const spinner = ora({
    text: chalk.gray(`connecting to ${theirNumber}...`),
    color: 'white'
  }).start()

  const topic = channelSecret(theirNumber, pin)
  const swarm = createSwarm(topic)
  // Set on the first connection, so the offline timeout can no longer queue a
  // copy of a message that is already on its way (and a second peer gets nothing).
  let connected = false

  swarm.join(topic, { server: false, client: true })

  swarm.on('connection', async (conn) => {
    conn.on('error', () => {})
    if (connected) {
      conn.destroy()
      return
    }
    connected = true
    spinner.stop()

    // streamx write() takes no callback; end() and wait for 'finish' so the
    // message is flushed before the swarm is destroyed.
    conn.end(createMessage(content))
    await Promise.race([
      new Promise((resolve) => conn.once('finish', resolve)),
      new Promise((resolve) => setTimeout(resolve, FLUSH_TIMEOUT))
    ])

    // ローカルPINがあればメッセージを保存
    const localPin = pinsStore.findByValue(pin)
    if (localPin) {
      messagesStore.append(localPin.value, {
        from: identity.number,
        content,
        isMine: true
      })
    }

    console.log(chalk.gray('[sent]'))
    // データ送信後、接続が相手に届くのを少し待つ
    await new Promise((r) => setTimeout(r, 500))
    await swarm.destroy()
    process.exit(0)
  })

  setTimeout(async () => {
    if (!connected) {
      spinner.stop()
      queueStore.append({ type: 'contact', theirNumber, pin, content })
      console.log(chalk.gray('// peer offline. queued for delivery (TTL: 72h)'))
      console.log(chalk.gray('// 0x0 queue  — to see pending messages'))
      await swarm.destroy()
      process.exit(0)
    }
  }, TTL)
}
