import fs from 'fs'
import path from 'path'
import { randomBytes } from 'crypto'
import { dataPath, ensurePrivateDir } from './home.js'

// A password that is part of an address: the connector URL of `c0x0 mcp --http` ('mcp') and the
// relay address of `c0x0 relay` ('relay').
const TOKEN_RE = /^[\w-]{43}$/

export function urlToken(name) {
  const file = dataPath(`${name}-token.json`)

  function load() {
    const { token } = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (typeof token !== 'string' || !TOKEN_RE.test(token)) throw new Error(`invalid password file: ${file} (make a new one with --new-token)`)
    return token
  }

  function replace() {
    const token = randomBytes(32).toString('base64url')
    ensurePrivateDir(path.dirname(file))
    const temp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(temp, JSON.stringify({ token }) + '\n', { mode: 0o600 })
    fs.renameSync(temp, file)
    return token
  }

  return { load, replace, loadOrCreate: () => fs.existsSync(file) ? load() : replace() }
}
