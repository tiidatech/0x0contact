import crypto from 'crypto'

// PIN: always 16 hex characters (1.8.1). Shorter ones can be found from what relays and DHT nodes see
// (a hash of number and PIN), so they cannot prove a first contact (pin-proof.js) and never go
// through public relays. Addresses of others with shorter PINs still work.
export const PIN_LENGTH = 16
export function generatePin() {
  return crypto.randomBytes(PIN_LENGTH / 2).toString('hex')
}

export function hashPin(pin) {
  return crypto.createHash('sha256').update(pin).digest('hex')
}
