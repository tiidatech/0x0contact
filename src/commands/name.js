import chalk from 'chalk'
import { PEER_NAME } from '../core/peer-name.js'
import { myName, setMyName } from '../storage/profile.js'

// c0x0 name [name] / c0x0 name --clear: the name people you talk to see next to your device's
// code. It is yours to choose; they see it as unchecked (docs/adr/0017).
export async function cmdName(value, opts = {}) {
  if (opts.clear && value !== undefined) {
    console.log(chalk.gray('// give a name or --clear, not both'))
    process.exitCode = 1
    return
  }
  if (opts.clear) {
    setMyName('')
    console.log(chalk.gray('// name cleared'))
    return
  }
  if (value === undefined) {
    const name = myName()
    console.log(name ? chalk.white(name) : chalk.gray('// no name. set one: c0x0 name "<name>"'))
    return
  }
  const name = setMyName(value)
  if (name === null) {
    console.log(chalk.gray(`// up to ${PEER_NAME.maxLength} characters, on one line, without control characters`))
    process.exitCode = 1
    return
  }
  if (!name) {
    console.log(chalk.gray('// name cleared'))
    return
  }
  console.log(chalk.gray('// my_name ') + chalk.white(name))
  console.log(chalk.gray('// people see it from your next connection, next to your device code'))
}
