import chalk from 'chalk'
import { generatePin } from '../core/pin.js'
import { parseExpiry } from '../core/expiry.js'
import { formatAddress } from '../core/uri.js'
import * as pinsStore from '../storage/pins.js'
import * as identityStore from '../storage/identity.js'
import * as queueStore from '../storage/queue.js'

function requireInit() {
  const identity = identityStore.load()
  if (!identity) {
    console.log(chalk.gray('// not initialized. run: 0x0 init'))
    process.exit(1)
  }
  return identity
}

// Creates and stores a PIN; shared by `pin new` and `setup`.
export function createPin({ label = '', expires, once, lobby = false } = {}) {
  const { expiry, expiresAt } = parseExpiry(expires, once)
  return pinsStore.create({ value: generatePin(), label, expiry, expiresAt, type: lobby ? 'lobby' : 'direct' })
}

export async function cmdPinNew(opts = {}) {
  const identity = requireInit()

  const pin = createPin(opts)

  console.log(chalk.gray('// new pin created'))
  console.log()
  console.log(chalk.gray('pin     ') + chalk.hex('#aaaaaa')(pin.value))
  console.log(chalk.gray('address ') + chalk.white(formatAddress(identity.number, pin.value)))
  if (pin.label) console.log(chalk.gray('label   ') + chalk.white(pin.label))
  if (pin.expiry !== 'none') console.log(chalk.gray('expiry  ') + chalk.gray(pin.expiry))
  if (pin.expiresAt) console.log(chalk.gray('expires ') + chalk.gray(new Date(pin.expiresAt).toLocaleString('ja-JP')))
}

export async function cmdPinList() {
  const identity = requireInit()

  const pins = pinsStore.getActive()
  if (pins.length === 0) {
    console.log(chalk.gray('// no active pins'))
    return
  }

  console.log(chalk.gray('// pins'))
  console.log()
  for (const pin of pins) {
    const label = pin.label ? chalk.white(pin.label) : chalk.gray('(no label)')
    const expiry = pin.expiry !== 'none' ? chalk.gray(` [${pin.expiry}]`) : ''
    console.log(`  ${chalk.hex('#aaaaaa')(pin.value.padEnd(6))}  ${label}${expiry}`)
    console.log(chalk.gray(`  ${formatAddress(identity.number, pin.value)}`))
  }
}

export async function cmdPinRotate(pinValue) {
  const identity = requireInit()

  const pin = pinsStore.findByValue(pinValue)
  if (!pin) {
    console.log(chalk.gray(`// pin ${pinValue} not found`))
    process.exit(1)
  }

  const newValue = generatePin(pin.value.length)
  queueStore.removeByPinId(pin.id)
  pinsStore.rotate(pin.id, newValue)

  console.log(chalk.gray('// pin rotated'))
  console.log(chalk.gray('old  ') + chalk.gray(pinValue))
  console.log(chalk.gray('new  ') + chalk.hex('#aaaaaa')(newValue))
  console.log()
  console.log(chalk.gray('// share the new address with your contact to continue'))
  console.log(chalk.white(formatAddress(identity.number, newValue)))
}

export async function cmdPinRevoke(pinValue) {
  requireInit()

  const pin = pinsStore.findByValue(pinValue)
  if (!pin) {
    console.log(chalk.gray(`// pin ${pinValue} not found`))
    process.exit(1)
  }

  queueStore.removeByPinId(pin.id)
  pinsStore.revoke(pin.id)
  console.log(chalk.gray(`// pin ${pinValue} revoked`))
}

export async function cmdPinInfo(pinValue) {
  const identity = requireInit()

  const pin = pinsStore.findByValue(pinValue)
  if (!pin) {
    console.log(chalk.gray(`// pin ${pinValue} not found`))
    process.exit(1)
  }

  console.log(chalk.gray('// pin_info'))
  console.log()
  console.log(chalk.gray('value    ') + chalk.hex('#aaaaaa')(pin.value))
  console.log(chalk.gray('address  ') + chalk.white(formatAddress(identity.number, pin.value)))
  console.log(chalk.gray('label    ') + chalk.white(pin.label || '(none)'))
  console.log(chalk.gray('expiry   ') + chalk.gray(pin.expiry))
  if (pin.expiresAt) {
    console.log(chalk.gray('expires  ') + chalk.gray(new Date(pin.expiresAt).toLocaleString('ja-JP')))
  }
  console.log(chalk.gray('created  ') + chalk.gray(new Date(pin.createdAt).toLocaleString('ja-JP')))
  console.log(chalk.gray('active   ') + chalk.gray(String(pin.isActive)))
}
