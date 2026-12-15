import fs from 'fs'
import os from 'os'
import path from 'path'

// Where 0x0 keeps its files: ZX0_HOME (or `c0x0 --home <dir>`), else ~/.0x0.
// Give each agent its own directory to keep their numbers, PINs and messages apart.
// Read once when first imported: bin/c0x0.js sets ZX0_HOME before any command loads storage.
export const DATA_DIR = process.env.ZX0_HOME
  ? path.resolve(process.env.ZX0_HOME)
  : path.join(os.homedir(), '.0x0')

export const dataPath = (...parts) => path.join(DATA_DIR, ...parts)

// Directories 0700 and files 0600 where the OS supports it (see /permissions.json).
export function ensurePrivateDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
}

export function appendPrivate(file, line) {
  ensurePrivateDir(path.dirname(file))
  fs.appendFileSync(file, line + '\n', { mode: 0o600 })
}
