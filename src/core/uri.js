// 0x0://NUMBER/PIN
const URI_RE = /^0x0:\/\/(0x0-\d+-\d+-\d+)\/(.+)$/

export function parseUri(uri) {
  const m = URI_RE.exec(uri)
  if (!m) return null
  return { number: m[1], pin: m[2] }
}

export function buildUri(number, pin) {
  return `0x0://${number}/${pin}`
}

export const NUMBER_RE = /^0x0-\d{3}-\d{4}-\d{4}$/
export const PIN_RE = /^[0-9a-f]{4,16}$/

// Strict form of parseUri: also checks the number and PIN formats.
export function parseAddress(uri) {
  const parsed = parseUri(uri.trim())
  return parsed && NUMBER_RE.test(parsed.number) && PIN_RE.test(parsed.pin) ? parsed : null
}

// A page anyone can open in a browser to message this address (web chat over WebRTC).
// The address stays in the fragment, which browsers never send to the server.
export function buildWebChatUrl(number, pin) {
  return `https://0x0.contact/chat#${number}/${pin}`
}
