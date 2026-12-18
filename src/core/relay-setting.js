import { checkUrl } from '../public-relays/nostr.js'

// ZX0_RELAY=wss://host#password: reach the network through a relay (`c0x0 relay`), for places that
// block UDP. Unset: never.
export const relayUrl = () => process.env.ZX0_RELAY || null

// ZX0_PUBLIC_RELAYS=on (or a list of wss:// URLs): also use public Nostr relays, as a last resort for
// places without UDP and without a relay of one's own (ADR 0016). Both sides need it. Unset: never.
// Run by people we do not know: they see IP addresses and when, not who or what.
export const DEFAULT_PUBLIC_RELAYS = [
  'wss://relay.primal.net/',
  'wss://nos.lol/',
  'wss://offchain.pub/',
  'wss://relay.nostr.net/'
]
const MAX_PUBLIC_RELAYS = 8

export function publicRelays() {
  const value = (process.env.ZX0_PUBLIC_RELAYS || '').trim()
  if (!value || /^(off|0|no|false)$/i.test(value)) return null
  if (/^(on|1|yes|true)$/i.test(value)) return DEFAULT_PUBLIC_RELAYS
  const urls = [...new Set(value.split(/[\s,]+/).map(checkUrl).filter(Boolean))].slice(0, MAX_PUBLIC_RELAYS)
  return urls.length ? urls : null
}
