import { formatAddress } from './uri.js'
import { publicRelays } from './relay-setting.js'
import { STRONG_PIN } from './pin-proof.js'

// The link for one of our own PINs, as we show it to be shared. With public relays on it carries
// the mark (uri.js), but only on a 16-character PIN: public relays never carry shorter ones.
export function ownAddress(number, pin) {
  return formatAddress(number, pin, { relays: !!publicRelays() && String(pin).length >= STRONG_PIN })
}

// Said under a marked address (setup, pin new): what ?r means, and that it may be left out.
export const MARK_LINE = '// ?r in the address says you can be reached through public relays. it turns nothing on; without it the address works the same'
