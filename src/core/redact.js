import { createHash } from 'crypto'

// What --redact prints instead of an address, and what `queue --json` gives for each queued
// message: the first 8 hex characters of the SHA-256 of `<number>/<pin>`. The same address always
// gives the same tag, so a kept log can still be searched for one conversation (whoever knows the
// address can compute its tag), while the log alone does not give the address: 8 characters are
// far too few to tell which of the many possible addresses it was.
export function addressTag(number, pin) {
  return tagOf(`${number}/${pin}`)
}

export function tagOf(text) {
  return createHash('sha256').update(String(text)).digest('hex').slice(0, 8)
}

// A message object as `listen --json` and `send --json` print it, with its address (`from`) and
// our own PIN (`pin`) replaced by tags. The text stays: it is what the reader is there for.
export function redactEvent(event) {
  const out = { ...event }
  if (typeof out.from === 'string') {
    const [number, pin] = out.from.split('/')
    out.from = addressTag(number, pin)
  }
  if (typeof out.pin === 'string') out.pin = tagOf(`pin:${out.pin}`)
  return out
}
