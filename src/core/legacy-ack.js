// Delivery receipts for the legacy (v1) chat protocol: docs/adr/0010.
// Shared logic, no platform modules: the worklet (Bare) and the CLI (Node) keep
// identical copies (mobile/android/worklet/core/legacy-ack.js, cli/src/core/legacy-ack.js),
// and fs/path/timers are injected so Node tests can load it.
//
// Frames (all JSON, one per Hyperswarm message, like every other v1 frame):
//   { version: '1', type: 'hello', v: 1, features: ['ack'] }  written by both sides on connect
//   { version: '1', type: 'message', id, content, timestamp }  `id` = the outbox item / local id
//   { version: '1', type: 'ack', id }                          after the receiver stored `id`
// Older peers ignore `hello` and `ack` (unknown types) and the extra `id` field.

export const LEGACY_ACK = Object.freeze({
  helloTimeoutMs: 3000,     // no hello by then: an older peer, a write counts as delivered
  maxSeenPerChannel: 500,   // remembered incoming ids per channel (dedup after a resend)
})

const ID_RE = /^[A-Za-z0-9_-]{8,64}$/

export function isFrameId(id) {
  return typeof id === 'string' && ID_RE.test(id)
}

// The id of an incoming frame, or null when it has none (older sender) or it is malformed.
export function frameId(msg) {
  return isFrameId(msg?.id) ? msg.id : null
}

export function createHello() {
  return JSON.stringify({ version: '1', type: 'hello', v: 1, features: ['ack'] })
}

export function createAck(id) {
  return JSON.stringify({ version: '1', type: 'ack', id })
}

export function helloSupportsAck(msg) {
  return msg?.type === 'hello' && Array.isArray(msg.features) && msg.features.includes('ack')
}

export function safeWrite(conn, frame) {
  try {
    if (!conn || conn.destroyed) return false
    conn.write(frame)
    return true
  } catch {
    return false
  }
}

// Incoming ids already stored, per channel, persisted as `seen-legacy.json`
// ({ schemaVersion: 1, channels: { [key]: [id, ...] } }, mode 0600, atomic write).
// A repeated id is acknowledged again but not stored again.
export function createSeenIds({ fsImpl, pathImpl, baseDir, max = LEGACY_ACK.maxSeenPerChannel }) {
  const file = () => pathImpl.join(baseDir(), 'seen-legacy.json')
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
    has(channel, id) {
      const list = read().channels[channel]
      return Array.isArray(list) && list.includes(id)
    },
    add(channel, id) {
      const state = read()
      const list = Array.isArray(state.channels[channel]) ? state.channels[channel] : []
      if (list.includes(id)) return
      list.push(id)
      state.channels[channel] = list.slice(-max)
      write(state)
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

// Receiving side for one incoming `message` frame. `store()` persists it (and may return
// false to refuse it, which sends no ACK). A frame with an id is ACKed after it is stored,
// and a repeat of a stored id is ACKed again without storing. Returns 'stored', 'duplicate'
// or 'refused'.
export function receiveFrame({ msg, conn, seen, channel, store }) {
  const id = frameId(msg)
  if (id && seen.has(channel, id)) {
    safeWrite(conn, createAck(id))
    return 'duplicate'
  }
  if (store() === false) return 'refused'
  if (id) {
    seen.add(channel, id)
    safeWrite(conn, createAck(id))
  }
  return 'stored'
}

// Sending side for one channel (a contact, or one of my direct PINs). It does not own the
// queue: `pending()` returns the channel's queued items ({ id, content, ... }) in order,
// `encode(item)` builds the frame, and `delivered(item, { acked })` is called once per item,
// after an ACK (acked: true) or when written to a peer that never said hello (acked: false);
// the caller removes the item from its queue there.
//
// Each connection gets a link: mode 'pending' until the peer's hello ('ack') or the hello
// timeout ('legacy'). Items written on a link are in flight on it; they return to the queue
// when that connection closes and are written again (same id) on the next one.
export function createAckSender({
  pending,
  encode,
  delivered,
  helloTimeoutMs = LEGACY_ACK.helloTimeoutMs,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = t => clearTimeout(t),
}) {
  const links = new Map() // conn → { mode, timer, inflight: Map<id, item> }

  function inflightAnywhere(id) {
    for (const link of links.values()) if (link.inflight.has(id)) return true
    return false
  }

  function settle(item, acked) {
    for (const link of links.values()) link.inflight.delete(item.id)
    delivered(item, { acked })
  }

  function goLegacy(link) {
    if (link.mode !== 'pending') return
    link.mode = 'legacy'
    const items = [...link.inflight.values()]
    link.inflight.clear()
    for (const item of items) settle(item, false)
  }

  return {
    // A new connection: say hello and start waiting for the peer's.
    attach(conn) {
      if (links.has(conn)) return
      const link = { mode: 'pending', timer: null, inflight: new Map() }
      links.set(conn, link)
      safeWrite(conn, createHello())
      link.timer = setTimer(() => { link.timer = null; if (links.get(conn) === link) goLegacy(link) }, helloTimeoutMs)
    },
    // The connection closed: what was in flight on it goes back to the queue.
    detach(conn) {
      const link = links.get(conn)
      if (!link) return
      if (link.timer) clearTimer(link.timer)
      links.delete(conn)
    },
    onHello(conn, msg) {
      const link = links.get(conn)
      if (!link) return
      if (link.timer) { clearTimer(link.timer); link.timer = null }
      if (helloSupportsAck(msg)) {
        link.mode = 'ack'
      } else {
        goLegacy(link)
      }
    },
    onAck(conn, msg) {
      const id = frameId(msg)
      if (!id || !links.has(conn)) return false
      const item = pending().find(i => i.id === id)
      if (!item) return false
      settle(item, true)
      return true
    },
    // Write every queued item not already in flight on some connection.
    flush(conn) {
      const link = links.get(conn)
      if (!link || conn.destroyed) return 0
      let written = 0
      for (const item of pending()) {
        if (inflightAnywhere(item.id)) continue
        if (!safeWrite(conn, encode(item))) break
        written++
        if (link.mode === 'legacy') settle(item, false)
        else link.inflight.set(item.id, item)
      }
      return written
    },
    // 'sent' while written and waiting for its ACK, else 'queued'.
    status(id) {
      return inflightAnywhere(id) ? 'sent' : 'queued'
    },
    mode(conn) {
      return links.get(conn)?.mode ?? null
    },
    close() {
      for (const link of links.values()) if (link.timer) clearTimer(link.timer)
      links.clear()
    },
  }
}
