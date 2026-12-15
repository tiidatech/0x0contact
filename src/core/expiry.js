// PIN lifetimes such as 24h, 7d or 2w
export const DURATION_RE = /^(\d+)(h|d|w)$/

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

// { expiry, expiresAt } for a PIN: a duration such as 24h, 7d or 2w, 'once'
// (expires after the first message), or none.
export function parseExpiry(expires, once = false) {
  if (once || expires === 'once') return { expiry: 'once', expiresAt: null }
  if (!expires || expires === 'none') return { expiry: 'none', expiresAt: null }
  const match = expires.match(DURATION_RE)
  if (!match) return { expiry: expires, expiresAt: null }
  return { expiry: expires, expiresAt: Date.now() + Number(match[1]) * UNIT_MS[match[2]] }
}
