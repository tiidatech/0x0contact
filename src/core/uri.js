// A 0x0 address is a number plus a PIN. It is shared as a link:
//   https://0x0.contact/a#<number>/<pin>
// An owner who has public relays on (ZX0_PUBLIC_RELAYS, or the app's setting) shares
//   https://0x0.contact/a?r#<number>/<pin>
// so that someone whose network lets only public relays out can tell, before waiting, whether
// they can reach it. The mark only informs: it turns nothing on. Older versions ignore it.
// The number and PIN ride in the URL fragment, which browsers never send to a server.
// The older form 0x0://<number>/<pin> is still accepted as input everywhere, and so is the bare
// <number>/<pin> that `c0x0 listen --json` reports as `from`.
// (0x0://v2/... invitations are a different thing; see identity-v2.js.)
// Runs in Node and in the browser UI, so it uses only URL and decodeURIComponent.

export const NUMBER_RE = /^0x0-\d{3}-\d{4}-\d{4}$/
export const PIN_RE = /^[0-9a-f]{4,16}$/

export const ADDRESS_BASE = 'https://0x0.contact/a'
const ADDRESS_HOSTS = new Set(['0x0.contact', 'www.0x0.contact'])
const ADDRESS_PATHS = new Set(['/a', '/a/'])
const LEGACY_RE = /^0x0:\/\/(0x0-\d+-\d+-\d+)\/(.+)$/i
const FRAGMENT_RE = /^(0x0-\d+-\d+-\d+)\/(.+)$/i

// Dashes a Japanese (or other) keyboard types for '-', as the iOS app's NewChatSheet.asciiOnly.
const DASH_LOOKALIKES = /[ー－‐‑‒–—―−ｰ]/g

// What people type or paste, as the apps take it: full-width characters from an IME made plain
// (NFKC), dash look-alikes made '-', spaces dropped, letters lowercase (0X0-…, an upper-case PIN).
function plain(text) {
  return text.normalize('NFKC').replace(DASH_LOOKALIKES, '-').replace(/\s+/g, '').toLowerCase()
}

// A typed number, made comparable; 11 digits with or without dashes get the 0x0- form (as iOS).
// Anything else is returned as it is, for NUMBER_RE to refuse.
export function normalizeNumber(text) {
  if (typeof text !== 'string') return text
  const number = plain(text)
  const digits = number.replace(/-/g, '')
  if (/^[\d-]+$/.test(number) && digits.length === 11) {
    return `0x0-${digits.slice(0, 3)}-${digits.slice(3, 7)}-${digits.slice(7)}`
  }
  return number
}

// A typed PIN, made comparable (PINs are lowercase hex).
export function normalizePin(text) {
  return typeof text === 'string' ? plain(text) : text
}

function decode(text) {
  try {
    return decodeURIComponent(text)
  } catch {
    return null
  }
}

function parseLink(text) {
  if (!/^https?:\/\//i.test(text)) return null
  let url
  try {
    url = new URL(text)
  } catch {
    return null
  }
  if (url.username || url.password || url.port) return null
  if (!ADDRESS_HOSTS.has(url.hostname) || !ADDRESS_PATHS.has(url.pathname)) return null
  const fragment = decode(url.hash.slice(1))
  const m = fragment && FRAGMENT_RE.exec(fragment)
  return m ? { number: m[1], pin: m[2], relays: url.searchParams.has(RELAYS_MARK) } : null
}

// Splits an address in any of these forms into { number, pin } without checking their formats.
// A link also says whether it carries the public relays mark (relays: true or false); the other
// forms cannot carry it (relays is left out: not known).
export function parseUri(text) {
  if (typeof text !== 'string') return null
  const legacy = LEGACY_RE.exec(text)
  if (legacy) return { number: legacy[1], pin: legacy[2] }
  const bare = FRAGMENT_RE.exec(text)
  if (bare) return { number: bare[1], pin: bare[2] }
  return parseLink(text)
}

// Strict form of parseUri: takes the address as typed or pasted (full-width, spaces, upper case,
// as the apps do), and checks the number and PIN formats.
export function parseAddress(text) {
  if (typeof text !== 'string') return null
  const parsed = parseUri(text.normalize('NFKC').trim())
  if (!parsed) return null
  const number = normalizeNumber(parsed.number)
  const pin = normalizePin(parsed.pin)
  if (!NUMBER_RE.test(number) || !PIN_RE.test(pin)) return null
  return parsed.relays === undefined ? { number, pin } : { number, pin, relays: parsed.relays }
}

// The query key of the public relays mark: https://0x0.contact/a?r#<number>/<pin>.
export const RELAYS_MARK = 'r'

// The shareable link for an address; with relays, the mark that its owner has public relays on.
// Without options it is also how an address is compared (MCP `from`, contacts): never marked.
export function formatAddress(number, pin, { relays = false } = {}) {
  return `${ADDRESS_BASE}${relays ? `?${RELAYS_MARK}` : ''}#${number}/${pin}`
}

// The older 0x0://number/pin form, for clients released before the link form.
export function buildLegacyUri(number, pin) {
  return `0x0://${number}/${pin}`
}

// A page anyone can open in a browser to message this address (web chat over WebRTC).
// The address stays in the fragment, which browsers never send to the server.
export function buildWebChatUrl(number, pin) {
  return `https://0x0.contact/chat#${number}/${pin}`
}
