// The name people give themselves, shown to the people they talk to: docs/adr/0017.
// Shared logic, no platform modules: the worklet (Bare) and the CLI (Node) keep identical
// copies (mobile/android/worklet/core/peer-name.js, cli/src/core/peer-name.js); fs/path are
// injected so Node tests can load it.
//
// Frame (JSON, one per Hyperswarm message, like every other v1 frame):
//   { version: '1', type: 'name', name: '<up to 25 characters>' }   '' = no name
// Written on every connection once the device on the other side was admitted (PIN proof and
// device check passed), before anything queued, and again when the name changes. Older peers
// ignore the unknown type.
//
// A name is a label the other person chose. Nothing checks it: it is never proof of who they
// are, and it is always shown next to the code of the device that sent it.

export const PEER_NAME = Object.freeze({
  maxLength: 25,      // characters (Unicode code points), as WhatsApp's profile name
  maxChannels: 2000,  // remembered names
})

// Control characters, line and paragraph separators, characters that change the direction
// of text, and invisible ones that could hide what a name says. The zero width joiner and
// non-joiner stay: emoji and some scripts need them. Plain ranges, no \p{}: the worklet's
// JavaScript may have no Unicode data.
const FORBIDDEN = /[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u115F\u1160\u180E\u200B\u200E\u200F\u2028-\u202E\u2060-\u206F\u3164\uFEFF\uFFA0\uFFF9-\uFFFB]/

const KEY_RE = /^[0-9a-f]{64}$/

// A name as given → the name to keep ('' = none), or null when it cannot be used.
// Spaces around it are dropped. A name with anything in FORBIDDEN (also at either end), or
// with more than 25 characters, is refused.
export function cleanName(value) {
  if (typeof value !== 'string') return null
  let name = value
  try { name = name.normalize('NFC') } catch {}
  if (FORBIDDEN.test(name)) return null
  name = name.trim()
  if ([...name].length > PEER_NAME.maxLength) return null
  return name
}

export function createNameFrame(name) {
  return JSON.stringify({ version: '1', type: 'name', name: cleanName(name) ?? '' })
}

// A received frame → the name ('' = they have none), or null (ignore it).
export function parseNameFrame(msg) {
  if (msg?.type !== 'name') return null
  return cleanName(msg.name)
}

// Write my name on a connection. Never throws.
export function writeName(conn, name) {
  try {
    if (!conn || conn.destroyed) return false
    conn.write(createNameFrame(name))
    return true
  } catch {
    return false
  }
}

// The latest name per channel (keyed like seen ids: 'pin:<id>:<valueHash>', 'contact:<id>',
// 'lobby:<id>:<valueHash>:<short key>'), with the key of the device that sent it, persisted
// as `peer-names.json` ({ schemaVersion: 1, channels: { [channel]: { name, key } } }, mode
// 0600, atomic write). A name is only shown for the device that sent it.
export function createNameStore({ fsImpl, pathImpl, baseDir, max = PEER_NAME.maxChannels }) {
  const file = () => pathImpl.join(baseDir(), 'peer-names.json')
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
  function valid(entry) {
    return entry && typeof entry === 'object' && KEY_RE.test(entry.key ?? '') && cleanName(entry.name)
  }
  // `key` (optional): the device on the channel now, its full key or the first 16 hex characters.
  function matches(entry, key) {
    if (!key) return true
    return entry.key === key || (key.length === 16 && entry.key.startsWith(key))
  }
  return {
    // { name, key } or null
    entry(channel, key) {
      const entry = read().channels[channel]
      return valid(entry) && matches(entry, key) ? { name: entry.name, key: entry.key } : null
    },
    // The name the device `key` gave on `channel`, or ''.
    get(channel, key) {
      return this.entry(channel, key)?.name ?? ''
    },
    // Remember what `key` said on `channel` ('' forgets it). True when it changed.
    apply(channel, key, name) {
      if (name === null || name === undefined || !KEY_RE.test(key ?? '')) return false
      const clean = cleanName(name)
      if (clean === null) return false
      const state = read()
      const old = state.channels[channel]
      if (!clean) {
        if (!old) return false
        delete state.channels[channel]
      } else {
        if (old?.name === clean && old?.key === key) return false
        delete state.channels[channel]
        state.channels[channel] = { name: clean, key }
        const keys = Object.keys(state.channels)
        for (const k of keys.slice(0, Math.max(0, keys.length - max))) delete state.channels[k]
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

// The code of a device, from its key: the first 8 hex characters as 'abcd-ef01'. Shown next
// to every name, so two people who give the same name still look different.
export function deviceCode(key) {
  if (typeof key !== 'string' || !/^[0-9a-f]{8}/.test(key)) return ''
  return `${key.slice(0, 4)}-${key.slice(4, 8)}`
}
