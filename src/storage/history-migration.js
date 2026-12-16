import fs from 'fs'
import path from 'path'
import { migrateContactHistory } from '../core/contact-history.js'
import { hashPin } from '../core/pin.js'
import { DATA_DIR, dataPath } from './home.js'

const LOCK = dataPath('history-migration.lock')
const LOCK_WAIT_MS = 10_000

let settled = false

function writeFile(file, text) {
  const fd = fs.openSync(file, 'w', 0o600)
  try {
    fs.writeFileSync(fd, text)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

function holderIsGone() {
  try {
    const pid = Number(fs.readFileSync(LOCK, 'utf8'))
    if (!pid) return Date.now() - fs.statSync(LOCK).mtimeMs > LOCK_WAIT_MS
    process.kill(pid, 0)
    return false
  } catch (error) {
    return error?.code === 'ESRCH'
  }
}

// The web UI and an MCP server may start at the same moment on the same data.
function withLock(fn) {
  const deadline = Date.now() + LOCK_WAIT_MS
  while (true) {
    try {
      fs.writeFileSync(LOCK, String(process.pid), { flag: 'wx', mode: 0o600 })
      break
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      if (holderIsGone()) fs.rmSync(LOCK, { force: true })
      else if (Date.now() > deadline) throw new Error('history migration is locked')
      else sleep(50)
    }
  }
  try { return fn() } finally { fs.rmSync(LOCK, { force: true }) }
}

// Give each contact its own history, once (ADR 0012). Called before history, contacts or PINs
// are read or changed in a way that matters to it. On failure the old logs are still there and
// the next command tries again.
export function ensureHistoryMigrated() {
  if (settled || !fs.existsSync(DATA_DIR)) return
  settled = true
  try {
    if (JSON.parse(fs.readFileSync(dataPath('history-migration.json'), 'utf8')).done === true) return
  } catch {}
  try {
    withLock(() => migrateContactHistory({ fsImpl: fs, pathImpl: path, baseDir: DATA_DIR, hashPin, writeFile }))
  } catch {}
}
