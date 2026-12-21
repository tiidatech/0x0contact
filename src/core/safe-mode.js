// Agent Safe Mode (`c0x0 mcp --safe`): defaults for an agent that talks to people it does not control.
export const SAFE = Object.freeze({
  defaultExpiry: '7d',          // a PIN created without `expires`/`once` lapses after a week
  maxMessageBytes: 16 * 1024,   // longer incoming messages are cut; longer outgoing ones refused
  messagesPerMinute: 30,        // per sender; the rest are dropped
  maxInbox: 500                 // messages waiting for the agent; the rest are dropped
})

// One sentence of the limits, for the agent's instructions and --help.
export const SAFE_SUMMARY = `PINs expire after ${SAFE.defaultExpiry} unless you pass expires or once, public PINs are off, ` +
  `no message history is kept or read, web chat is off unless ZX0_WEB_CHAT=on, messages are limited to ` +
  `${SAFE.maxMessageBytes / 1024} KB, and a sender's messages past ${SAFE.messagesPerMinute} a minute are dropped`

// Owner approves (`c0x0 mcp --owner-approves`, ZX0_OWNER_APPROVES=on, and the default with --safe):
// what lets someone in is left to the owner (`c0x0 devices`, `c0x0 approve`, `c0x0 web`), never to
// the AI, whom a stranger's message may try to talk into it.
// The flag wins over the variable; ZX0_OWNER_APPROVES=off turns the --safe default off.
// With --http it is not the default yet: an AI that answers on public PINs from elsewhere would
// stop working without a word. It becomes the default there in the next version, which
// ownerApprovesNotice says at start; ZX0_OWNER_APPROVES=off already keeps today's behaviour then.
const OWNER_ON = /^(on|1|yes|true)$/
const OWNER_OFF = /^(off|0|no|false)$/

export function ownerApproves({ flag = false, safe = false, env = process.env } = {}) {
  if (flag) return true
  const setting = String(env.ZX0_OWNER_APPROVES ?? '').toLowerCase()
  if (OWNER_ON.test(setting)) return true
  if (OWNER_OFF.test(setting)) return false
  return safe
}

// What `mcp --http` says once on stderr when nothing chose either way (no --safe, no
// --owner-approves, ZX0_OWNER_APPROVES neither on nor off); null otherwise.
export function ownerApprovesNotice({ flag = false, safe = false, remote = false, env = process.env } = {}) {
  if (!remote || flag || safe) return null
  const setting = String(env.ZX0_OWNER_APPROVES ?? '').toLowerCase()
  if (OWNER_ON.test(setting) || OWNER_OFF.test(setting)) return null
  return '// notice: from the next version, mcp --http turns --owner-approves on by default: the AI can then no longer ' +
    'allow a waiting device, make a public PIN or answer a public PIN\'s requester you have not let in. ' +
    'to have that now: --owner-approves (or ZX0_OWNER_APPROVES=on). to keep today\'s behaviour after the update: ZX0_OWNER_APPROVES=off'
}

// Runs before any storage module loads, so the switches below take effect.
// ZX0_WEB_CHAT=on still allows web chat. The data directory is not changed (the number
// `setup` gave out must stay the same); use --home / ZX0_HOME to give an agent its own.
export function applySafeModeEnv(env = process.env) {
  env.ZX0_HISTORY = 'off'
  if (env.ZX0_WEB_CHAT !== 'on') env.ZX0_WEB_CHAT = 'off'
}

// At most `limit` calls per key in any window. Keys with nothing recent are forgotten,
// so a flood from many throwaway keys does not grow memory for the life of the process.
export function createRateLimiter(limit, windowMs = 60_000, now = Date.now) {
  const seen = new Map()
  let lastSweep = now()
  return key => {
    const t = now()
    if (t - lastSweep >= windowMs) {
      for (const [k, times] of seen) if (t - times[times.length - 1] >= windowMs) seen.delete(k)
      lastSweep = t
    }
    const times = seen.get(key) ?? []
    while (times.length && t - times[0] >= windowMs) times.shift()
    if (times.length >= limit) return false
    times.push(t)
    seen.set(key, times)
    return true
  }
}

// Cuts text to at most maxBytes of UTF-8 without splitting a character.
export function truncateBytes(text, maxBytes) {
  const { read } = new TextEncoder().encodeInto(text, new Uint8Array(maxBytes))
  return read < text.length ? { text: text.slice(0, read), truncated: true } : { text, truncated: false }
}
