import fs from 'fs'
import path from 'path'
import { cleanName } from '../core/peer-name.js'
import { DATA_DIR, ensurePrivateDir } from './home.js'

// What I tell the people I talk to about myself: profile.json ({ schemaVersion: 1, name }).
// The name is read again for every new connection, so a running `c0x0 mcp` or `c0x0 web`
// sends a new name from its next connection on (docs/adr/0017).
const FILE = () => path.join(DATA_DIR, 'profile.json')

export function myName() {
  try {
    const state = JSON.parse(fs.readFileSync(FILE(), 'utf8'))
    return state?.schemaVersion === 1 ? cleanName(state.name) ?? '' : ''
  } catch {
    return ''
  }
}

// Returns the name kept ('' = none), or null when it cannot be used (nothing changes then).
export function setMyName(value) {
  const name = cleanName(value)
  if (name === null) return null
  ensurePrivateDir(DATA_DIR)
  const temp = `${FILE()}.tmp`
  fs.writeFileSync(temp, JSON.stringify({ schemaVersion: 1, name }) + '\n', { mode: 0o600 })
  fs.renameSync(temp, FILE())
  return name
}
