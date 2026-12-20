import { STRONG_PIN } from './pin-proof.js'

// PINs shorter than 16 characters: made by 0x0 before 1.8.1, and by older versions of the apps. Anyone
// who sees where one is used can try every value, and proving one on first contact counts for
// little (peer-gate.js). Nothing about connecting changes for them: the owner is told, once in a
// listing, to put a new one in its place (`pin rotate` keeps its label and expiry; the old address
// stops working and its history stays readable under the old value).
export const isShortPin = pin => typeof pin?.value === 'string' && pin.value.length < STRONG_PIN

// The one line under a listing of `pins`, or null when none is short.
export const shortPinsLine = pins => shortPinsText(pins.filter(isShortPin).length)

// The same for `n` short PINs.
export function shortPinsText(n) {
  if (!n) return null
  return `// ${n} of your pins ${n === 1 ? 'is' : 'are'} short (older): anyone who sees where ${n === 1 ? 'it' : 'one'} is used can find it. make a new one with c0x0 pin rotate <pin> and give the new address`
}
