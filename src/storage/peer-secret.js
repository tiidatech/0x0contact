import fs from 'fs'
import path from 'path'
import os from 'os'
import crypto from 'crypto'

// Secret that per-channel peer keys are derived from. Losing it changes every
// key peers have pinned for this device, so it is created once and never replaced.
const FILE = path.join(os.homedir(), '.0x0', 'peer-secret.json')
const SECRET_RE = /^[0-9a-f]{64}$/

let cached = null

function create() {
  // Write a complete temp file, then link it into place: linking fails if another
  // process created the secret first, and nobody ever reads a half-written file.
  fs.mkdirSync(path.dirname(FILE), { recursive: true, mode: 0o700 })
  const temp = `${FILE}.${process.pid}.tmp`
  fs.writeFileSync(temp, JSON.stringify({ secret: crypto.randomBytes(32).toString('hex') }) + '\n', { mode: 0o600 })
  try {
    fs.linkSync(temp, FILE)
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error
  } finally {
    fs.unlinkSync(temp)
  }
}

export function load() {
  if (cached) return cached
  if (!fs.existsSync(FILE)) create()
  const { secret } = JSON.parse(fs.readFileSync(FILE, 'utf8'))
  if (typeof secret !== 'string' || !SECRET_RE.test(secret)) throw new Error(`invalid peer secret: ${FILE}`)
  cached = Buffer.from(secret, 'hex')
  return cached
}
