import chalk from 'chalk'
import { createInterface } from 'node:readline/promises'
import { generateNumber } from '../core/identity.js'
import * as identityStore from '../storage/identity.js'
import * as pinsStore from '../storage/pins.js'
import * as queueStore from '../storage/queue.js'

// Renewing revokes every PIN and cannot be undone, so it asks first
// (the one exception to "no confirmation" in CLAUDE.md). --yes skips the
// question; without a terminal to ask on, it refuses instead of guessing.
async function confirmRenew(number, pinCount) {
  console.log(chalk.gray(`// renew number ${number}?`))
  console.log(chalk.gray(`// you get a new number and all ${pinCount} PIN(s) are revoked.`))
  console.log(chalk.gray('// anyone with your current number or PINs can no longer reach you. this cannot be undone.'))
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const answer = await rl.question(chalk.gray('// type "renew" to continue: '))
    return answer.trim().toLowerCase() === 'renew'
  } finally {
    rl.close()
  }
}

export async function cmdRenew({ yes = false } = {}) {
  const identity = identityStore.load()
  if (!identity) {
    console.log(chalk.gray('// not initialized. run: 0x0 init'))
    process.exit(1)
  }

  if (!yes) {
    if (!process.stdin.isTTY) {
      console.log(chalk.gray('// renewing your number revokes all PINs and cannot be undone.'))
      console.log(chalk.gray('// to do it without a prompt, run: 0x0 renew --yes'))
      process.exit(1)
    }
    if (!(await confirmRenew(identity.number, pinsStore.getActive().length))) {
      console.log(chalk.gray('// cancelled. your number is unchanged'))
      return
    }
  }

  // 全PINを無効化
  const pins = pinsStore.getActive()
  queueStore.removeAllPinMessages()
  for (const pin of pins) {
    pinsStore.revoke(pin.id)
  }

  const newNumber = generateNumber()
  identityStore.save({ ...identity, number: newNumber, renewedAt: Date.now() })

  console.log(chalk.gray('// renewing number...'))
  console.log(chalk.gray(`// ${pins.length} pin(s) revoked`))
  console.log()
  console.log(chalk.gray('new number   ') + chalk.white(newNumber))
  console.log()
  console.log(chalk.gray('// all previous connections are now disconnected'))
}
