import chalk from 'chalk'
import * as identityStore from '../storage/identity.js'
import { numberToMnemonic, mnemonicToNumber } from '../core/mnemonic.js'
import { NUMBER_RE } from '../core/uri.js'

// "number backup": the public number written as 12 words. It is not a secret
// and not a recovery key: it does not prove ownership of the number and does not
// bring back PINs, contacts or history (see docs/adr/0005).

export function cmdBackup() {
  const identity = identityStore.load()
  if (!identity) { console.log(chalk.gray('// not initialized')); return }
  const words = numberToMnemonic(identity.number)
  console.log(chalk.gray('// number backup — your number as 12 words'))
  console.log()
  words.split(' ').forEach((w, i) => {
    console.log(`  ${String(i + 1).padStart(2)}. ${chalk.white(w)}`)
  })
  console.log()
  console.log(chalk.gray('// same as writing down ' + identity.number))
  console.log(chalk.gray('// not a recovery key: PINs, contacts and history are not included,'))
  console.log(chalk.gray('// and anyone can restore a number, so it does not prove it is yours'))
}

// Accepts the 12 words or the number itself. Never replaces a different
// existing number unless `force` is set.
export function cmdRestore(input, { force = false } = {}) {
  const text = String(input).trim()
  let number
  if (NUMBER_RE.test(text)) {
    number = text
  } else {
    try {
      number = mnemonicToNumber(text)
    } catch {
      console.log(chalk.gray('// not a number or 12-word number backup'))
      process.exit(1)
    }
  }

  let current = null
  try { current = identityStore.load() } catch { current = null }
  if (current?.number === number) {
    console.log(chalk.gray('// this number is already set'))
    return
  }
  if (current && !force) {
    console.log(chalk.gray(`// this device already uses ${current.number}`))
    console.log(chalk.gray('// to replace it, run again with --force (its PINs stop working)'))
    process.exit(1)
  }

  identityStore.save({ number, createdAt: Date.now() })
  console.log(chalk.gray('// number restored'))
  console.log(chalk.gray('number  ') + number)
  console.log(chalk.gray('// PINs, contacts and history are not restored. create new PINs to share'))
}
