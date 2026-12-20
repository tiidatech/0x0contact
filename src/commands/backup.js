import chalk from 'chalk'
import * as identityStore from '../storage/identity.js'
import { numberToMnemonic, mnemonicToNumber } from '../core/mnemonic.js'
import { NUMBER_RE, normalizeNumber } from '../core/uri.js'

// "number backup": the public number written as 12 words. It is not a secret
// and not a recovery key: it does not prove ownership of the number and does not
// bring back PINs, contacts or history (see docs/adr/0005).

export function cmdBackup() {
  const identity = identityStore.load()
  if (!identity) {
    console.log(chalk.gray('// not initialized. run: c0x0 init'))
    process.exit(1)
  }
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

// Accepts the 12 words or the number itself, as people paste them: the numbered list `backup`
// prints (`1. abandon 2. …`) and full-width characters from an IME too. Never replaces a
// different existing number, or an identity.json that cannot be read, unless `force` is set.
export function cmdRestore(input, { force = false } = {}) {
  const text = String(input).normalize('NFKC').trim()
  let number = normalizeNumber(text)
  if (!NUMBER_RE.test(number)) {
    try {
      number = mnemonicToNumber(text.split(/\s+/).filter(word => !/^\d+[.)]?$/.test(word)).join(' '))
    } catch {
      console.log(chalk.gray('// not a number or 12-word number backup'))
      process.exit(1)
    }
  }

  let current = null
  let damaged = null
  try { current = identityStore.load() } catch (error) {
    if (error?.code !== 'INVALID_LEGACY_IDENTITY') throw error
    damaged = error.path
  }
  if (current?.number === number) {
    console.log(chalk.gray('// this number is already set'))
    return
  }
  if (damaged && !force) {
    console.log(chalk.gray(`// ${damaged} is damaged. to replace it, run again with --force`))
    process.exit(1)
  }
  if (current && !force) {
    console.log(chalk.gray(`// this device already uses ${current.number}`))
    // PINs are kept and go with the new number; addresses given out with the old one stop working.
    console.log(chalk.gray(`// to replace it, run again with --force (addresses with ${current.number} in them stop working)`))
    process.exit(1)
  }

  identityStore.save({ number, createdAt: Date.now() }, { replaceDamaged: !!damaged })
  console.log(chalk.gray('// number restored'))
  console.log(chalk.gray('number  ') + number)
  console.log(chalk.gray(current || damaged
    ? '// PINs, contacts and history on this device are kept. share new addresses: c0x0 whoami'
    : '// PINs, contacts and history are not restored. create a PIN to share: c0x0 pin new'))
}
