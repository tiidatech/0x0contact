import fs from 'fs'
import path from 'path'
import { randomBytes } from 'crypto'
import { dataPath, ensurePrivateDir } from './home.js'

// The password in the connector URL of `c0x0 mcp --http`.
const FILE = dataPath('mcp-token.json')
const TOKEN_RE = /^[\w-]{43}$/

export function loadOrCreate() {
  return fs.existsSync(FILE) ? load() : replace()
}

export function load() {
  const { token } = JSON.parse(fs.readFileSync(FILE, 'utf8'))
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) throw new Error(`invalid connector token: ${FILE} (make a new one with --new-token)`)
  return token
}

export function replace() {
  const token = randomBytes(32).toString('base64url')
  ensurePrivateDir(path.dirname(FILE))
  const temp = `${FILE}.${process.pid}.tmp`
  fs.writeFileSync(temp, JSON.stringify({ token }) + '\n', { mode: 0o600 })
  fs.renameSync(temp, FILE)
  return token
}
