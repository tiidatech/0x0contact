// Bounds on what other devices send us (hardening). Nothing here answers the sender or says
// anything to the user: a frame past a bound is dropped as if it never came, and one that is not
// stored is never acknowledged, so a well-behaved sender keeps it and tries again later.

export const RECEIVE_LIMITS = Object.freeze({
  // One frame (one JSON message on a connection). The largest a 0x0 client writes is a message
  // of 65,536 UTF-16 units: at most 6 bytes each once JSON-escaped (\uXXXX), about 384 KiB, plus
  // a few hundred bytes around it. A file frame from the apps carries at most 96 KiB of base64.
  // 1 MiB leaves room for both and is what the relay and the local web UI take per frame. The
  // transport itself allows up to 16 MiB per frame.
  maxFrameBytes: 1024 * 1024,
  // A message's text, as `send`, the MCP tools, the web UI and the apps limit it.
  maxContentUnits: 65_536,
  // Frames read per device: a burst of `burstFrames`, then `framesPerSecond`. Past that the
  // connection is not read for a while (nothing is dropped: the sender waits, as on a slow line).
  // A sender flushing a long outbox gets through at that pace.
  burstFrames: 200,
  framesPerSecond: 20,
  // Bytes read per device the same way: 8 MiB at once, then 1 MiB a second.
  burstBytes: 8 * 1024 * 1024,
  bytesPerSecond: 1024 * 1024,
  // Devices whose pace is remembered across reconnects (oldest forgotten first).
  maxTrackedDevices: 1000,
})

// Public PINs (docs/adr/0013, 5), as in the apps (worklet core/lobby-peers.js).
export const PUBLIC_PIN_LIMITS = Object.freeze({
  maxRequesters: testNumber('ZX0_TEST_MAX_REQUESTERS') ?? 200, // people per public PIN; newer ones are turned away
  maxUnanswered: testNumber('ZX0_TEST_MAX_UNANSWERED') ?? 30, // messages kept from someone I have not answered
})

function testNumber(name) {
  const value = Number(globalThis.process?.env?.[name]) // the phone app (Bare) has no process
  return Number.isInteger(value) && value > 0 ? value : null
}

// Tests only: a smaller pace, so a flood is seen within seconds.
const pace = {
  burstFrames: testNumber('ZX0_TEST_BURST_FRAMES') ?? RECEIVE_LIMITS.burstFrames,
  framesPerSecond: testNumber('ZX0_TEST_FRAMES_PER_SECOND') ?? RECEIVE_LIMITS.framesPerSecond,
  burstBytes: RECEIVE_LIMITS.burstBytes,
  bytesPerSecond: RECEIVE_LIMITS.bytesPerSecond,
}

export function frameSize(raw) {
  if (typeof raw === 'string') return raw.length > RECEIVE_LIMITS.maxFrameBytes ? Infinity : Buffer.byteLength(raw)
  return Number.isInteger(raw?.byteLength) ? raw.byteLength : Infinity
}

// Two token buckets (frames and bytes) per device key. take() returns how many ms to wait
// before reading again (0: go on).
export function createPacer({ limits = pace, now = Date.now, maxKeys = RECEIVE_LIMITS.maxTrackedDevices } = {}) {
  const buckets = new Map()
  function bucket(key) {
    let b = buckets.get(key)
    if (b) {
      buckets.delete(key) // most recent last
    } else {
      b = { frames: limits.burstFrames, bytes: limits.burstBytes, at: now() }
      if (buckets.size >= maxKeys) buckets.delete(buckets.keys().next().value)
    }
    buckets.set(key, b)
    return b
  }
  return {
    take(key, bytes) {
      const b = bucket(key)
      const t = now()
      const seconds = Math.max(0, t - b.at) / 1000
      b.at = t
      b.frames = Math.min(limits.burstFrames, b.frames + seconds * limits.framesPerSecond) - 1
      b.bytes = Math.min(limits.burstBytes, b.bytes + seconds * limits.bytesPerSecond) - Math.min(bytes, limits.burstBytes)
      const wait = Math.max(
        b.frames < 0 ? (-b.frames / limits.framesPerSecond) * 1000 : 0,
        b.bytes < 0 ? (-b.bytes / limits.bytesPerSecond) * 1000 : 0
      )
      return Math.ceil(wait)
    },
    size: () => buckets.size,
  }
}

const shared = createPacer()
const paced = new WeakSet()

// Reads `conn` at the pace above, per device (its key; so reconnecting does not start afresh).
// Over it, the connection is paused and resumed once the pace allows: frames are only delayed.
// Idempotent; call it before the connection's own 'data' handlers run.
export function paceIncoming(conn, pacer = shared) {
  if (!conn || paced.has(conn) || typeof conn.on !== 'function') return conn
  paced.add(conn)
  const key = conn.remotePublicKey?.toString?.('hex') ?? conn
  let timer = null
  conn.on('data', (data) => {
    const wait = pacer.take(key, frameSize(data) === Infinity ? RECEIVE_LIMITS.maxFrameBytes : frameSize(data))
    if (wait <= 0 || timer || typeof conn.pause !== 'function') return
    conn.pause()
    timer = setTimeout(() => {
      timer = null
      if (!conn.destroyed) conn.resume()
    }, wait)
    timer.unref?.()
  })
  conn.once?.('close', () => { if (timer) clearTimeout(timer); timer = null })
  return conn
}
