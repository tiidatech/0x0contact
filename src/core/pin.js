import crypto from 'crypto'
import { relayUrl, publicRelays } from './relay-setting.js'

// PIN: デフォルト6文字の16進数 (a3f9c2 など)、最小4・最大16
// Behind a relay always 16, so that a first contact can be proved (pin-proof.js).
export function generatePin(len = 6) {
  if (relayUrl() || publicRelays()) len = 16
  const bytes = Math.ceil(len / 2)
  return crypto.randomBytes(bytes).toString('hex').slice(0, len)
}

export function hashPin(pin) {
  return crypto.createHash('sha256').update(pin).digest('hex')
}
