import chalk from 'chalk'
import { generatePin } from '../core/pin.js'
import * as identityStore from '../storage/identity.js'
import * as pinsStore from '../storage/pins.js'

export async function cmdInit() {
  const { identity, created } = identityStore.loadOrCreate()
  if (!created) {
    console.log(chalk.gray('// already initialized'))
    console.log()
    console.log(chalk.gray('your number  ') + chalk.white(identity.number))
    console.log(chalk.gray('// run: c0x0 pin list  to see your pins'))
    return
  }

  const pinValue = generatePin()
  pinsStore.create({ value: pinValue, label: 'default' })

  console.log(chalk.gray('// generating your number...'))
  console.log()
  console.log(chalk.gray('your number  ') + chalk.white(identity.number))
  console.log(chalk.gray('your pin     ') + chalk.hex('#aaaaaa')(pinValue))
  console.log()
  console.log(chalk.gray('// share your number and a pin with someone to start chatting'))
  console.log(chalk.gray('// example: c0x0 chat <their-number> <pin>'))
}
