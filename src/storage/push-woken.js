import fs from 'fs'
import { dataPath, ensurePrivateDir, DATA_DIR } from './home.js'

// When each channel's phone was last woken (docs/adr/0011), shared by every 0x0 process of this
// home: a new `c0x0 mcp` or `c0x0 send` does not wake a phone again for what already woke it.
const FILE = dataPath('push-woken.json')
const MAX = 500

function load() {
  try {
    const all = JSON.parse(fs.readFileSync(FILE, 'utf8'))
    return all && typeof all === 'object' && !Array.isArray(all) ? all : {}
  } catch {
    return {}
  }
}

export function lastWoken(channel) {
  const at = load()[channel]
  return Number.isFinite(at) ? at : null
}

export function recordWoken(channel, at = Date.now()) {
  try {
    const all = load()
    all[channel] = at
    const kept = Object.entries(all).sort((a, b) => b[1] - a[1]).slice(0, MAX)
    ensurePrivateDir(DATA_DIR)
    const tmp = `${FILE}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(kept)), { mode: 0o600 })
    fs.renameSync(tmp, FILE)
  } catch {}
}

export function forget(prefix) {
  try {
    const all = load()
    const kept = Object.fromEntries(Object.entries(all).filter(([k]) => !k.startsWith(prefix)))
    if (Object.keys(kept).length === Object.keys(all).length) return
    const tmp = `${FILE}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(kept), { mode: 0o600 })
    fs.renameSync(tmp, FILE)
  } catch {}
}
