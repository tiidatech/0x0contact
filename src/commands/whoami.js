import chalk from 'chalk'
import { ownAddress } from '../core/own-address.js'
import * as identityStore from '../storage/identity.js'
import * as pinsStore from '../storage/pins.js'
import { labelText } from '../core/label.js'
import { myName } from '../storage/profile.js'
import { shortPinsLine } from '../core/short-pins.js'
import { shortTag } from './pin.js'

export async function cmdWhoami() {
  const identity = identityStore.load()
  if (!identity) {
    console.log(chalk.gray('// not initialized. run: c0x0 init'))
    process.exit(1)
  }

  console.log(chalk.gray('// my_number'))
  console.log(chalk.white(identity.number))
  console.log()

  const name = myName()
  if (name) {
    console.log(chalk.gray('// my_name'))
    console.log(chalk.white(name))
    console.log()
  }

  const pins = pinsStore.getActive()
  if (pins.length > 0) {
    console.log(chalk.gray('// active_pins'))
    for (const p of pins) {
      const label = p.label ? chalk.white(labelText(p.label)) : chalk.gray('(no label)')
      const tag = p.type === 'lobby' ? chalk.gray('  public') : ''
      console.log(`  ${chalk.hex('#aaaaaa')(p.value)}  ${label}${tag}${shortTag(p)}`)
      console.log(chalk.gray(`  ${ownAddress(identity.number, p.value)}`))
    }
    const short = shortPinsLine(pins)
    if (short) {
      console.log()
      console.log(chalk.gray(short))
    }
  } else {
    console.log(chalk.gray('// no active pins. make one to share: c0x0 pin new'))
  }
}
