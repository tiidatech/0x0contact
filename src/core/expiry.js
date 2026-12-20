// How PIN lifetimes such as 24h, 7d or 2w are written; never 0 (a PIN dead on arrival). How long
// one may be is up to durationMs.
export const DURATION_RE = /^([1-9]\d*)(h|d|w)$/

// The longest lifetime a PIN can be given. Longer is the same as no expiry for anyone holding the
// address, and a number of hours big enough would give a date past what Date can show.
export const MAX_EXPIRY = '52w'
export const EXPIRY_HINT = `a duration from 1h up to ${MAX_EXPIRY}, such as 24h, 7d or 2w`

const MAX_TIMER_DELAY_MS = 2_147_000_000

// Node.js clamps setTimeout delays above a signed 32-bit millisecond value to
// 1ms. Keep long-lived PIN timers correct by waking up in bounded intervals.
export function scheduleAt(timestamp, callback) {
  let timer = null
  let cancelled = false

  const tick = () => {
    if (cancelled) return
    const remaining = timestamp - Date.now()
    if (remaining <= 0) {
      timer = null
      queueMicrotask(() => {
        if (!cancelled) void callback()
      })
      return
    }
    timer = setTimeout(tick, Math.min(remaining, MAX_TIMER_DELAY_MS))
  }

  tick()
  return {
    cancel() {
      cancelled = true
      if (timer) clearTimeout(timer)
      timer = null
    }
  }
}

const UNIT_MS = { h: 3_600_000, d: 86_400_000, w: 7 * 86_400_000 }
const MAX_EXPIRY_MS = 52 * UNIT_MS.w

// Milliseconds of a PIN lifetime such as 24h, up to MAX_EXPIRY; null when it is not one, 0 and
// longer ones included.
export function durationMs(value) {
  const match = typeof value === 'string' ? value.match(DURATION_RE) : null
  if (!match) return null
  const ms = Number(match[1]) * UNIT_MS[match[2]]
  return ms <= MAX_EXPIRY_MS ? ms : null
}

// { expiry, expiresAt } for a PIN: a duration such as 24h, 7d or 2w, 'once'
// (expires after the first message), or none. Anything else throws a RangeError rather than make a
// PIN that never expires (or is expired at once) while saying it does. A lifetime past MAX_EXPIRY
// is refused too, the same in the CLI, the web UI and the MCP tool, rather than cut short unsaid.
export function parseExpiry(expires, once = false) {
  if (once || expires === 'once') return { expiry: 'once', expiresAt: null }
  if (!expires || expires === 'none') return { expiry: 'none', expiresAt: null }
  const ms = durationMs(expires)
  if (ms === null) throw new RangeError(`expires: use ${EXPIRY_HINT}`)
  return { expiry: expires, expiresAt: Date.now() + ms }
}
