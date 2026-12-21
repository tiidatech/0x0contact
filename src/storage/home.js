import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'

// A leading ~ is the user's home. MCP client configs (JSON "env") and `--home=~/x` reach us without
// a shell to expand it, and a literal "~" directory under whatever the current directory is would
// give the agent a new number each time it starts somewhere else.
export function expandHome(dir) {
  if (dir === '~') return os.homedir()
  if (dir.startsWith('~/') || (path.sep === '\\' && dir.startsWith('~\\'))) return path.join(os.homedir(), dir.slice(2))
  return dir
}

// Where 0x0 keeps its files: ZX0_HOME (or `c0x0 --home <dir>`), else ~/.0x0.
// Give each agent its own directory to keep their numbers, PINs and messages apart.
// Read once when first imported: bin/c0x0.js sets ZX0_HOME before any command loads storage.
export const DATA_DIR = process.env.ZX0_HOME
  ? path.resolve(expandHome(process.env.ZX0_HOME))
  : path.join(os.homedir(), '.0x0')

export const dataPath = (...parts) => path.join(DATA_DIR, ...parts)

// Directories 0700 and files 0600 where the OS supports it (see /permissions.json).
// One that exists already (made by an older version, by hand, or restored from a copy) is closed
// to group and others too: `mode` only counts when something is created.
export function ensurePrivateDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  else tighten(dir, 0o700)
}

export function appendPrivate(file, line) {
  ensurePrivateDir(path.dirname(file))
  tighten(file, 0o600)
  fs.appendFileSync(file, line + '\n', { mode: 0o600 })
}

// Takes access away from group and others, once per path and process, and only from what this
// user owns. Nothing is said when it cannot be done (another owner, a file system without modes).
const tightened = new Set()
function tighten(target, mode) {
  if (tightened.has(target) || typeof process.getuid !== 'function') return
  try {
    const stat = fs.statSync(target)
    tightened.add(target)
    if (tightened.size > 5000) tightened.clear()
    if (stat.uid === process.getuid() && (stat.mode & 0o077) !== 0) fs.chmodSync(target, mode)
  } catch {} // not there yet: it is created with the right mode
}

// Replaces a file whole through a rename, so that another process reading it at the same time
// never sees it half written (and never takes a half-written list for a damaged one).
export function writePrivateAtomic(file, text) {
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`
  try {
    fs.writeFileSync(temp, text, { mode: 0o600 })
    fs.renameSync(temp, file)
  } finally {
    try { fs.unlinkSync(temp) } catch {}
  }
}

// A list file (pins.json, contacts.json) that exists but cannot be read as a list. It is never
// taken for an empty list: the next change would write over everything that was in it.
export function damagedFileError(file, cause) {
  const error = new Error(`damaged file: ${file}`)
  error.code = 'ZX0_DAMAGED_FILE'
  error.path = file
  if (cause) error.cause = cause
  return error
}

// Reads a JSON list of records. Missing or blank (nothing in it to lose) is an empty list;
// anything else that is not a list of objects throws ZX0_DAMAGED_FILE.
export function readList(file) {
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  if (!text.trim()) return []
  let list
  try { list = JSON.parse(text) } catch (error) { throw damagedFileError(file, error) }
  if (!Array.isArray(list) || !list.every(item => item && typeof item === 'object' && !Array.isArray(item))) {
    throw damagedFileError(file)
  }
  return list
}

// Several 0x0 processes may share one home (c0x0 mcp, listen, setup run side by side). A change
// reads a list and writes it back: under this lock, so that one process does not write over what
// another added a moment before. A damaged list found while changing it says so (bin/c0x0.js).
export function withFileLock(file, fn) {
  ensurePrivateDir(path.dirname(file))
  return withLockDir(file + '.lock', () => {
    try { return fn() } catch (error) {
      if (error?.code === 'ZX0_DAMAGED_FILE') error.changing = true
      throw error
    }
  })
}

// A lock is a directory (mkdir either makes it or finds it, on every OS) with a file naming the
// process that took it. Only that process removes it: one that gave up waiting used to carry on
// and then remove the lock of whoever held it, so a third one went in at the same time.
// A lock is held for a few milliseconds; one untouched for LOCK_STALE_MS was left by a process
// that died, and is taken over: moved aside under a name of our own first, so of two processes
// that found it stale only one takes it. A lock that never comes free throws ZX0_LOCK_BUSY.
export const LOCK_STALE_MS = 5_000
const LOCK_WAIT_MS = LOCK_STALE_MS + 2_000
const OWNER = 'owner'

export function withLockDir(lock, fn) {
  const token = `${process.pid}.${crypto.randomBytes(8).toString('hex')}`
  const until = Date.now() + LOCK_WAIT_MS
  for (;;) {
    try {
      fs.mkdirSync(lock)
      break
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
    takeOverStale(lock, token)
    if (Date.now() > until) {
      const error = new Error(`lock busy: ${lock}`)
      error.code = 'ZX0_LOCK_BUSY'
      error.path = lock
      throw error
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
  }
  try {
    fs.writeFileSync(path.join(lock, OWNER), token)
  } catch (error) {
    try { fs.rmSync(lock, { recursive: true, force: true }) } catch {}
    throw error
  }
  try { return fn() } finally { release(lock, token) }
}

function release(lock, token) {
  let owner = null
  try { owner = fs.readFileSync(path.join(lock, OWNER), 'utf8') } catch {}
  if (owner !== token) return // taken over meanwhile (we held it too long): it is not ours now
  try { fs.unlinkSync(path.join(lock, OWNER)) } catch {}
  try { fs.rmdirSync(lock) } catch {}
}

function takeOverStale(lock, token) {
  try {
    if (Date.now() - fs.statSync(lock).mtimeMs <= LOCK_STALE_MS) return
  } catch {
    return // gone meanwhile: try again
  }
  const aside = `${lock}.${token}.stale`
  try { fs.renameSync(lock, aside) } catch { return } // another process took it over first
  try { fs.rmSync(aside, { recursive: true, force: true }) } catch {}
}
