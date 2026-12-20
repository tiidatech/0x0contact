import chalk from 'chalk'
import qrcode from 'qrcode-terminal'
import { normalizePin } from '../core/uri.js'
import { ownAddress } from '../core/own-address.js'
import * as identityStore from '../storage/identity.js'
import * as pinsStore from '../storage/pins.js'
import { labelText } from '../core/label.js'

function log(msg) {
  console.log(chalk.gray(msg))
}

export function cmdQr(pin) {
  const identity = identityStore.load()
  if (!identity) {
    log('// not initialized. run: c0x0 init')
    process.exit(1)
  }

  const pinEntry = pinsStore.findByValue(normalizePin(pin) || pin)
  if (!pinEntry) {
    log(`// pin ${pin} not found`)
    process.exit(1)
  }

  const uri = ownAddress(identity.number, pin)

  console.log()
  log(`// ${uri}`)
  console.log()

  qrcode.generate(uri, { small: true })

  const label = pinEntry.label ? `  · label: ${labelText(pinEntry.label)}` : ''
  console.log()
  log(`// scan to connect${label}`)
}
