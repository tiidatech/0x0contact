import fs from 'fs'
import path from 'path'
import { dataPath } from './home.js'
import { ROOT_SECRET_BYTES, generateRootSecret } from '../core/identity-v2.js'

// The root secret of the self-managed identity (docs/adr/0005). Created only on
// request, never replaced: replacing it changes who this device is to every contact.
// Never print it; the recovery phrase is shown only by an explicit command.
const FILE = dataPath('root-identity.json')
const SECRET_RE = /^[0-9a-f]{64}$/

function invalid() {
  const error = new Error(`invalid root identity: ${FILE}`)
  error.code = 'INVALID_ROOT_IDENTITY'
  return error
}

export function exists() {
  return fs.existsSync(FILE)
}

// Returns the root secret, or null if this device has no root identity yet.
export function load() {
  if (!fs.existsSync(FILE)) return null
  let record
  try {
    record = JSON.parse(fs.readFileSync(FILE, 'utf8'))
  } catch {
    throw invalid()
  }
  if (!record || record.schemaVersion !== 1 || typeof record.rootSecret !== 'string' || !SECRET_RE.test(record.rootSecret)) {
    throw invalid()
  }
  return Buffer.from(record.rootSecret, 'hex')
}

// Creates the root identity from `secret` (a new random one by default).
// Fails with code ROOT_IDENTITY_EXISTS instead of overwriting.
export function create(secret = generateRootSecret(), now = Date.now()) {
  if (!Buffer.isBuffer(secret) || secret.length !== ROOT_SECRET_BYTES) throw new TypeError('root secret must be 32 bytes')
  fs.mkdirSync(path.dirname(FILE), { recursive: true, mode: 0o700 })
  const temp = `${FILE}.${process.pid}.tmp`
  const record = { schemaVersion: 1, rootSecret: secret.toString('hex'), createdAt: now }
  fs.writeFileSync(temp, JSON.stringify(record) + '\n', { mode: 0o600 })
  try {
    // Linking fails if the file already exists, so two processes cannot both create one.
    fs.linkSync(temp, FILE)
  } catch (error) {
    if (error?.code === 'EEXIST') {
      const exists = new Error(`root identity already exists: ${FILE}`)
      exists.code = 'ROOT_IDENTITY_EXISTS'
      throw exists
    }
    throw error
  } finally {
    fs.unlinkSync(temp)
  }
  return secret
}
