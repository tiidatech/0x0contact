import fs from 'fs'
import { dataPath, writePrivateAtomic } from './home.js'

// What the running `c0x0 listen` last said about itself, every 30 s: { pid, at, network,
// relaysOnly, connected, lastConnectedAt, paused }. For `c0x0 status`, and for a watchdog that
// wants more than "the process is there": counts and states only, never a number, PIN or message.
const FILE = dataPath('receiver-status.json')

export function write(status) {
  try { writePrivateAtomic(FILE, JSON.stringify(status) + '\n') } catch {} // a full disk: still receiving
}

export function read() {
  try {
    const status = JSON.parse(fs.readFileSync(FILE, 'utf8'))
    return status && typeof status === 'object' && Number.isFinite(status.at) ? status : null
  } catch {
    return null
  }
}

