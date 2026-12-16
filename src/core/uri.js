// A 0x0 address is a number plus a PIN. It is shared as a link:
//   https://0x0.contact/a#<number>/<pin>
// The number and PIN ride in the URL fragment, which browsers never send to a server.
// The older form 0x0://<number>/<pin> is still accepted as input everywhere.
// (0x0://v2/... invitations are a different thing; see identity-v2.js.)
// Runs in Node and in the browser UI, so it uses only URL and decodeURIComponent.

export const NUMBER_RE = /^0x0-\d{3}-\d{4}-\d{4}$/
export const PIN_RE = /^[0-9a-f]{4,16}$/

export const ADDRESS_BASE = 'https://0x0.contact/a'
const ADDRESS_HOSTS = new Set(['0x0.contact', 'www.0x0.contact'])
const ADDRESS_PATHS = new Set(['/a', '/a/'])
const LEGACY_RE = /^0x0:\/\/(0x0-\d+-\d+-\d+)\/(.+)$/
const FRAGMENT_RE = /^(0x0-\d+-\d+-\d+)\/(.+)$/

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
  return m ? { number: m[1], pin: m[2] } : null
}

// Splits an address in either form into { number, pin } without checking their formats.
export function parseUri(text) {
  if (typeof text !== 'string') return null
  const legacy = LEGACY_RE.exec(text)
  if (legacy) return { number: legacy[1], pin: legacy[2] }
  return parseLink(text)
}

// Strict form of parseUri: trims, and checks the number and PIN formats.
export function parseAddress(text) {
  if (typeof text !== 'string') return null
  const parsed = parseUri(text.trim())
  return parsed && NUMBER_RE.test(parsed.number) && PIN_RE.test(parsed.pin) ? parsed : null
}

// The shareable link for an address.
export function formatAddress(number, pin) {
  return `${ADDRESS_BASE}#${number}/${pin}`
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
