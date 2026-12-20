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
  console.log(chalk.gray(pinCount
    ? `// you get a new number and all ${pinCount} PIN(s) are revoked.`
    : '// you get a new number. you have no active PINs.'))
  console.log(chalk.gray('// anyone with your current number or PINs can no longer reach you. this cannot be undone.'))
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const answer = await rl.question(chalk.gray('// type "renew" to continue: '))
    return answer.trim().toLowerCase() === 'renew'
  } catch (error) {
    // Ctrl+C or Ctrl+D at the prompt: a no.
    if (error?.code === 'ABORT_ERR') {
      console.log()
      return null
    }
    throw error
  } finally {
    rl.close()
  }
}

export async function cmdRenew({ yes = false } = {}) {
  const identity = identityStore.load()
  if (!identity) {
    console.log(chalk.gray('// not initialized. run: c0x0 init'))
    process.exit(1)
  }

  if (!yes) {
    if (!process.stdin.isTTY) {
      console.log(chalk.gray('// renewing your number revokes all PINs and cannot be undone.'))
      console.log(chalk.gray('// to do it without a prompt, run: c0x0 renew --yes'))
      process.exit(1)
    }
    const answer = await confirmRenew(identity.number, pinsStore.getActive().length)
    if (!answer) {
      console.log(chalk.gray('// cancelled. your number is unchanged'))
      if (answer === null) process.exitCode = 130
      return
    }
  }

  // The new number first: if it cannot be written, nothing has changed. PINs are then revoked
  // in one write, and their queued messages dropped. A damaged pins.json stops it before anything.
  pinsStore.loadAll()
  const newNumber = generateNumber()
  identityStore.save({ ...identity, number: newNumber, renewedAt: Date.now() })
  const pins = pinsStore.revokeAll()
  queueStore.removeAllPinMessages()

  console.log(chalk.gray('// renewing number...'))
  console.log(chalk.gray(`// ${pins.length} pin(s) revoked`))
  console.log()
  console.log(chalk.gray('new number   ') + chalk.white(newNumber))
  console.log()
  console.log(chalk.gray('// all previous connections are now disconnected'))
  console.log(chalk.gray('// to be reachable again, make a PIN: c0x0 pin new'))
}
