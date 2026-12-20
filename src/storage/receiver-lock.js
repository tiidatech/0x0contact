import fs from 'fs'
import os from 'os'
import { execFileSync } from 'child_process'
import { dataPath, ensurePrivateDir, DATA_DIR } from './home.js'

const FILE = dataPath('receiver.lock')
// Held for a moment by the one process that replaces a stale lock, so two starters never both do.
const TAKEOVER = dataPath('receiver.lock.takeover')
const TAKEOVER_STALE_MS = 10_000

// Two receivers on one home (`c0x0 listen`, `c0x0 mcp`, `c0x0 web`, or a `pipe` / `chat` on one of
// my own PINs) announce the same PINs with the same key: whichever the other side reaches gets the
// message, and when one stops it takes the address away from the other too, which stays deaf for
// minutes. So the first one takes this file; a second receiver refuses to start, and a short-lived
// command (approve) leaves the announcing to the one running. A crash leaves the file behind; it
// counts only while its process is alive, on this machine, since its last boot.
//
// The file: { pid, startedAt, command, pins, public, host, boot, bootedAt }. `pins`: the ids of the
// PINs it receives on, or null for all of them (including ones made later); `public`: false when
// it leaves public PINs alone (mcp --safe).

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM' // alive, but someone else's
  }
}

// When this machine booted (ms), and on Linux its boot id: a lock from before a restart of the
// machine (or from another container with the same data directory) is stale whatever its pid is.
function bootId() {
  try { return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null } catch { return null }
}
const bootedAt = () => Date.now() - os.uptime() * 1000
const BOOT_SLACK_MS = 120_000

// Linux: from /proc, which is there even where `ps` is not (slim containers). The start time is
// field 22 of /proc/<pid>/stat, in clock ticks (100 a second on Linux) after the boot time in
// /proc/stat. null when it cannot be read.
function startedAtProc(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    const ticks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19])
    const btime = Number(/^btime (\d+)$/m.exec(fs.readFileSync('/proc/stat', 'utf8'))?.[1])
    return Number.isFinite(ticks) && Number.isFinite(btime) ? btime * 1000 + ticks * 10 : null
  } catch {
    return null
  }
}

// Elsewhere from `ps`, by its full path first: a PATH without it must not make every lock look alive.
function startedAtPs(pid) {
  for (const ps of ['/bin/ps', '/usr/bin/ps', 'ps']) {
    try {
      const elapsed = execFileSync(ps, ['-p', String(pid), '-o', 'etime='], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
      const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(elapsed) // [[dd-]hh:]mm:ss
      if (!match) return null
      const [days = 0, hours = 0, minutes, seconds] = match.slice(1).map(n => Number(n ?? 0))
      return Date.now() - (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000
    } catch (error) {
      if (error.code !== 'ENOENT') return null
    }
  }
  return null
}

// When a process started (ms), or null if that cannot be told.
function startedAt(pid) {
  if (process.platform === 'win32') return null
  return process.platform === 'linux' ? (startedAtProc(pid) ?? startedAtPs(pid)) : startedAtPs(pid)
}

function readRaw() {
  try { return fs.readFileSync(FILE, 'utf8') } catch { return null }
}

// The lock in `raw` while its process still runs (not this one), else null. A process that started
// well after the lock was taken only got the same pid again.
function live(raw) {
  let lock
  try { lock = JSON.parse(raw) } catch { return null }
  if (!lock || typeof lock !== 'object') return null
  const { pid, startedAt: locked } = lock
  if (pid === process.pid || !alive(pid)) return null
  if (typeof lock.host === 'string' && lock.host !== os.hostname()) return null
  if (typeof lock.boot === 'string' && bootId() && lock.boot !== bootId()) return null
  if (Number.isFinite(lock.bootedAt) && Math.abs(lock.bootedAt - bootedAt()) > BOOT_SLACK_MS) return null
  const started = startedAt(pid)
  if (started !== null && Number.isFinite(locked) && started > locked + 5000) return null
  return lock
}

// The receiver running for this home (another process), or null: { pid, command, pins, public }.
export function holder() {
  const raw = readRaw()
  return raw === null ? null : live(raw)
}

// What the lock file says and whether it still counts (`c0x0 status`): { lock, live }, or null when
// there is none. A lock left by a process that is gone is `live: false` (the next receiver takes it).
export function inspect() {
  const raw = readRaw()
  if (raw === null) return null
  let lock
  try { lock = JSON.parse(raw) } catch { return { lock: null, live: false } }
  if (!lock || typeof lock !== 'object') return { lock: null, live: false }
  return { lock, live: lock.pid === process.pid || !!live(raw) }
}

// Whether `lock` (a holder) receives on `pin`.
export function serves(lock, pin) {
  if (!lock || !pin) return false
  if (pin.type === 'lobby' && lock.public === false) return false
  return !Array.isArray(lock.pins) || lock.pins.includes(pin.id)
}

function content({ command, pins, isPublic }) {
  return JSON.stringify({
    pid: process.pid, startedAt: Date.now(), command, pins: pins ?? null, public: isPublic !== false,
    host: os.hostname(), boot: bootId(), bootedAt: bootedAt()
  })
}

// The lock appears whole or not at all (written aside, then linked in place: link fails if there
// is one), so a reader never takes a half-written one for stale.
function create(text) {
  const tmp = `${FILE}.${process.pid}.tmp`
  fs.writeFileSync(tmp, text, { mode: 0o600 })
  try {
    fs.linkSync(tmp, FILE)
  } catch (error) {
    if (error.code === 'EEXIST') throw error
    fs.writeFileSync(FILE, text, { flag: 'wx', mode: 0o600 }) // a file system without links
  } finally {
    try { fs.unlinkSync(tmp) } catch {}
  }
}

// Replace the stale lock `stale` (as read) with ours. Only the one process that holds the takeover
// marker does it, and only if the lock is still the one it found stale.
function takeOver(stale, text) {
  try {
    fs.writeFileSync(TAKEOVER, String(process.pid), { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if (error.code !== 'EEXIST') return false
    // One left by a starter that died in between.
    try {
      const pid = Number(fs.readFileSync(TAKEOVER, 'utf8'))
      if (!alive(pid) || Date.now() - fs.statSync(TAKEOVER).mtimeMs > TAKEOVER_STALE_MS) fs.unlinkSync(TAKEOVER)
    } catch {}
    return false
  }
  try {
    if (readRaw() !== stale) return false
    const tmp = `${FILE}.${process.pid}.tmp`
    fs.writeFileSync(tmp, text, { mode: 0o600 })
    fs.renameSync(tmp, FILE)
    return true
  } catch {
    return false
  } finally {
    try { fs.unlinkSync(TAKEOVER) } catch {}
  }
}

const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

// Returns null once this process holds the lock (released on exit), or the holder that does.
// `command` names this receiver; `pins`: the PIN ids it receives on (null: all); `isPublic`: false
// when it leaves public PINs alone.
export function acquire({ command = 'listen', pins = null, isPublic = true } = {}) {
  try { ensurePrivateDir(DATA_DIR) } catch { return null }
  const text = content({ command, pins, isPublic })
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      create(text)
      process.once('exit', release)
      return null
    } catch (error) {
      if (error.code !== 'EEXIST') return null // cannot write here: nothing to protect against either
    }
    const raw = readRaw()
    if (raw === null) continue // gone meanwhile: try again
    const lock = live(raw)
    if (lock) return lock
    if (takeOver(raw, text)) {
      process.once('exit', release)
      return null
    }
    pause(50) // another starter is replacing it: see who won
  }
  return holder()
}

// Only the lock of this process: a stale one taken over by another must stay.
export function release() {
  try {
    if (JSON.parse(fs.readFileSync(FILE, 'utf8')).pid === process.pid) fs.unlinkSync(FILE)
  } catch {}
}

const KNOWN = ['listen', 'mcp', 'web', 'pipe', 'chat']
const what = lock => KNOWN.includes(lock?.command) ? `c0x0 ${lock.command}` : 'c0x0 (listen, mcp or web)'

// The one line a second receiver prints before it exits.
export const busyLine = lock => `// another ${what(lock)} already receives for this home (pid ${lock.pid}). stop it first`

// For a pipe or chat on one of my own PINs while a receiver runs there: it would take the address
// away from it.
export const receiverRunning = lock => `another ${what(lock)} receives for this home (pid ${lock.pid}): talk through it, or stop it first`

// Whether `lock` (a holder) also waits for the contacts written to lately: listen without --pin,
// mcp and web do (src/web/api.js listenContacts), and pick up new ones while they run.
export const waitsForContacts = lock => !!lock && !Array.isArray(lock.pins)

// For a pipe or chat to a contact while such a receiver runs: both would join their address with
// the same key, and their device keeps switching between the two (a reply reaches only one).
// `c0x0 send` is fine next to it: what it cannot deliver at once stays queued for the receiver.
export const contactReceiverRunning = lock => `another ${what(lock)} already waits for this contact for this home (pid ${lock.pid}): send through it (c0x0 send works while it runs), or stop it first`

// For commands: take the lock, or say who has it and exit 1.
export function acquireOrExit(options = {}, print = line => console.error(line)) {
  const lock = acquire(options)
  if (!lock) return
  print(busyLine(lock))
  process.exit(1)
}
