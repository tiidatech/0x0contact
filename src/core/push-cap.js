// Notification send capabilities on legacy (v1) chats: docs/adr/0011 (relay v3), P0.3.
// Shared logic, no platform modules: the worklet (Bare) and the CLI (Node) keep identical
// copies (mobile/android/worklet/core/push-cap.js, cli/src/core/push-cap.js); fs/path/timers
// are injected so Node tests can load it.
//
// Frame (JSON, one per Hyperswarm message, like every other v1 frame):
//   { version: '1', type: 'push-cap', cap: '0x0push3.<route>.<secret>',
//     preview: 'full' | 'name' | 'none', pk?: <base64url X25519>, tag?: <base64url 16 bytes> }
//                                                                          receiver opted in
//   { version: '1', type: 'push-cap', cap: null }                          receiver opted out
// Written once per connection, after the peer's hello, and again when what the peer was told
// changes. Older peers ignore the unknown type and the new fields. `pk`/`tag` are only sent
// when preview is 'full' or 'name' (push-preview.js): then the sender seals { tag, text? } to
// `pk` and the receiver shows its own name for `tag`.
//
// The capability only lets its holder ask the relay to show an alert on the receiver's
// device. It never carries numbers, PINs or names. Never log it.

import { buildNotifyRequest, decodeSendCapability, encodeSendCapability } from './push-v3.js'
import { isPreviewKey, isPreviewMode, isPreviewTag } from './push-preview.js'

export const PUSH_CAP = Object.freeze({
  notifyDelayMs: 8000,        // a message still waiting this long after it was queued → notify
  notifyIntervalMs: 60_000,   // at most one notify per channel per minute (client side)
  maxChannels: 1000,          // remembered capabilities
})

// Preview fields that are complete and valid, or {} (preview off).
function previewFields(value) {
  const preview = value?.preview
  if (preview === 'full' || preview === 'name') {
    return isPreviewKey(value.pk) && isPreviewTag(value.tag) ? { preview, pk: value.pk, tag: value.tag } : { preview: 'none' }
  }
  return isPreviewMode(preview) ? { preview } : {}
}

// `cap`: a capability string or null; `preview`: { preview, pk, tag } (optional).
export function createPushCapFrame(cap, preview) {
  const frame = { version: '1', type: 'push-cap', cap: cap ?? null }
  return JSON.stringify(cap ? { ...frame, ...previewFields(preview) } : frame)
}

// A received frame → { cap, preview?, pk?, tag? } (store it), { cap: null } (forget it), or
// null (ignore). Invalid preview fields only switch the preview off.
export function parsePushCapFrame(msg) {
  if (msg?.type !== 'push-cap') return null
  if (msg.cap === null) return { cap: null }
  return decodeSendCapability(msg.cap) ? { cap: msg.cap, ...previewFields(msg) } : null
}

// A stored value (a capability string, or { cap, preview, pk, tag }) → normalized entry or null.
function normalizeEntry(value) {
  if (typeof value === 'string') return decodeSendCapability(value) ? { cap: value } : null
  if (value && typeof value === 'object' && decodeSendCapability(value.cap)) return { cap: value.cap, ...previewFields(value) }
  return null
}

export function capabilityString(routeId, secret) {
  return encodeSendCapability({ routeId, secret })
}

// The body of the notify request for a stored capability: { v, route, secret }, plus
// `payload` (an encrypted preview, push-preview.js) when one is given.
export function notifyRequestFor(cap, payload) {
  const decoded = decodeSendCapability(cap)
  if (!decoded) return null
  try {
    return buildNotifyRequest(payload ? { ...decoded, payload } : decoded)
  } catch {
    return buildNotifyRequest(decoded)
  }
}

// The latest capability received per channel (a contact, one of my PINs), persisted as
// `push-caps.json` ({ schemaVersion: 1, channels: { [key]: cap | { cap, preview, pk, tag } } },
// mode 0600, atomic write). A plain string is a capability without preview fields.
export function createCapStore({ fsImpl, pathImpl, baseDir, max = PUSH_CAP.maxChannels }) {
  const file = () => pathImpl.join(baseDir(), 'push-caps.json')
  function read() {
    try {
      if (!fsImpl.existsSync(file())) return { schemaVersion: 1, channels: {} }
      const state = JSON.parse(fsImpl.readFileSync(file(), 'utf8'))
      if (state?.schemaVersion === 1 && state.channels && typeof state.channels === 'object' && !Array.isArray(state.channels)) return state
    } catch {}
    return { schemaVersion: 1, channels: {} }
  }
  function write(state) {
    try {
      fsImpl.mkdirSync(baseDir(), { recursive: true })
      const temp = `${file()}.tmp`
      fsImpl.writeFileSync(temp, JSON.stringify(state) + '\n', { mode: 0o600 })
      fsImpl.renameSync(temp, file())
    } catch {}
  }
  return {
    get(channel) {
      return normalizeEntry(read().channels[channel])?.cap ?? null
    },
    // { cap, preview?, pk?, tag? } or null
    entry(channel) {
      return normalizeEntry(read().channels[channel])
    },
    // Apply a parsed frame: a capability replaces the stored one, null forgets it.
    apply(channel, parsed) {
      if (!parsed) return false
      const state = read()
      if (parsed.cap === null) {
        if (!(channel in state.channels)) return false
        delete state.channels[channel]
      } else {
        const next = normalizeEntry(parsed)
        if (!next) return false
        const value = Object.keys(next).length === 1 ? next.cap : next
        if (JSON.stringify(state.channels[channel]) === JSON.stringify(value)) return false
        delete state.channels[channel]
        state.channels[channel] = value
        const keys = Object.keys(state.channels)
        for (const key of keys.slice(0, Math.max(0, keys.length - max))) delete state.channels[key]
      }
      write(state)
      return true
    },
    // Forget every channel whose key starts with `prefix` (a revoked PIN, a removed contact).
    dropPrefix(prefix) {
      const state = read()
      const keys = Object.keys(state.channels).filter(k => k.startsWith(prefix))
      if (!keys.length) return
      for (const k of keys) delete state.channels[k]
      write(state)
    },
  }
}

// Receiver side: write my capability once per connection, after the peer's hello.
// `current(channel)` returns my capability for that chat (opted in), null (opted out after opting in: peers
// must forget it) or undefined (never opted in: nothing to say). `preview(channel)` (optional)
// returns the preview fields for that channel ({ preview, pk?, tag? }). `refresh(conns)` after
// opting in or out, or after the preview setting changed, tells connections that already said
// hello, if what they were told changed. `conns` items are connections or { conn, channel }.
export function createCapSharer({ current, preview = () => undefined }) {
  const told = new WeakMap() // conn → { channel, frame } (frame undefined: hello seen, nothing written)

  function tell(conn) {
    const seen = told.get(conn)
    const cap = current(seen?.channel)
    if (cap === undefined) return false
    let fields
    try { fields = cap ? preview(seen?.channel) : undefined } catch {}
    const frame = createPushCapFrame(cap, fields)
    if (seen?.frame === frame) return false
    try {
      if (conn.destroyed) return false
      conn.write(frame)
      told.set(conn, { channel: seen?.channel, frame })
      return true
    } catch {
      return false
    }
  }

  return {
    onHello(conn, channel) {
      if (!conn || told.has(conn)) return false
      told.set(conn, { channel, frame: undefined })
      return tell(conn)
    },
    refresh(conns) {
      let written = 0
      for (const item of conns) {
        const conn = item && 'conn' in item && !item.write ? item.conn : item
        if (conn && told.has(conn) && tell(conn)) written++
      }
      return written
    },
  }
}

// Sender side: decide when to ask the relay to wake the receiver.
// `queued(channel)` is called whenever a new message is queued for a channel.
// `oldestPending(channel)` returns when the oldest unacknowledged message of that channel was
// queued (ms), or null. Once a message has waited `delayMs` and the channel is not connected
// and has a capability, `send(cap, channel)` is called once (the sender looks up the preview
// fields and the newest waiting message for that channel itself). A channel is notified at most once
// per `intervalMs`, and again only after new messages were queued since the last notify.
export function createNotifyScheduler({
  capFor,
  isConnected,
  oldestPending,
  send,
  enabled = () => true,
  delayMs = PUSH_CAP.notifyDelayMs,
  intervalMs = PUSH_CAP.notifyIntervalMs,
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = t => clearTimeout(t),
  // Shared with other processes (push-woken.js): when a channel was last woken, and recording it.
  lastSent = () => null,
  recordSent = () => {},
}) {
  const channels = new Map() // channel → { timer, fresh, lastAt }

  function state(channel) {
    let s = channels.get(channel)
    if (!s) { s = { timer: null, fresh: false, lastAt: null }; channels.set(channel, s) }
    const shared = lastSent(channel)
    if (Number.isFinite(shared) && (s.lastAt === null || shared > s.lastAt)) s.lastAt = shared
    return s
  }

  function arm(channel, s, ms) {
    if (s.timer) return
    s.timer = setTimer(() => { s.timer = null; fire(channel, s) }, ms)
  }

  function fire(channel, s) {
    if (!s.fresh) return
    const oldest = oldestPending(channel)
    if (!enabled() || !Number.isFinite(oldest)) { s.fresh = false; return }
    // A connection that is about to drop can still look alive: while something is waiting,
    // look again later instead of giving up (the ACK clears `oldest` once it is delivered).
    if (isConnected(channel)) { arm(channel, s, delayMs); return }
    const cap = capFor(channel)
    if (!cap) { s.fresh = false; return }
    const wait = Math.max(oldest + delayMs - now(), s.lastAt === null ? 0 : s.lastAt + intervalMs - now())
    if (wait > 0) { arm(channel, s, wait); return }
    s.fresh = false
    s.lastAt = now()
    try { if (send(cap, channel) !== false) recordSent(channel, s.lastAt) } catch {}
  }

  return {
    queued(channel) {
      const s = state(channel)
      s.fresh = true
      arm(channel, s, delayMs)
    },
    forget(channel) {
      const s = channels.get(channel)
      if (s?.timer) clearTimer(s.timer)
      channels.delete(channel)
    },
    pending(channel) {
      return !!channels.get(channel)?.timer
    },
    close() {
      for (const s of channels.values()) if (s.timer) clearTimer(s.timer)
      channels.clear()
    },
  }
}
