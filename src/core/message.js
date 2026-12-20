// メッセージフォーマット（モバイル版と共通）
import { RECEIVE_LIMITS, frameSize } from './receive-limits.js'

// `id` (optional): the sender's outbox id, so the receiver can ACK and de-duplicate (ADR 0010).
export function createMessage(content, id = null) {
  return JSON.stringify({
    version: '1',
    type: 'message',
    ...(id ? { id } : {}),
    content,
    timestamp: Date.now()
  })
}

export function createFileMessage(filename, mimeType, dataBase64) {
  return Buffer.from(JSON.stringify({
    version: '1',
    type: 'file',
    filename,
    mimeType,
    data: dataBase64,
    timestamp: Date.now(),
  }))
}

export function createPing() {
  return JSON.stringify({ version: '1', type: 'ping' })
}

// 玄関PIN → 専用PINへの移行通知（受け取り側には表示しない）
// newUri stays in the 0x0:// form: it is wire format shared with the mobile apps and
// rust-core, and receivers act on newPin only. Shareable links use formatAddress (uri.js).
export function createPinMigrate(myNumber, newPin) {
  return JSON.stringify({
    version: '1',
    type: 'pin_migrate',
    newPin,
    newUri: `0x0://${myNumber}/${newPin}`,
    timestamp: Date.now()
  })
}

// An incoming frame → the message, or null for anything to drop without a word: larger than
// RECEIVE_LIMITS.maxFrameBytes (not even parsed), not JSON, not an object with a version and a
// type, or a message/file whose fields are not what every 0x0 client writes (receive-limits.js).
export function parseMessage(raw) {
  if (frameSize(raw) > RECEIVE_LIMITS.maxFrameBytes) return null
  let msg
  try {
    msg = JSON.parse(raw.toString())
  } catch {
    return null
  }
  return validFrame(msg) ? msg : null
}

const shortString = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max
const optionalString = (v, max) => v === undefined || v === null || (typeof v === 'string' && v.length <= max)

function validFrame(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return false
  if (!(shortString(msg.version, 16) || (Number.isFinite(msg.version) && msg.version > 0))) return false
  if (!shortString(msg.type, 32)) return false
  if (msg.type === 'message') {
    return typeof msg.content === 'string' && msg.content.length <= RECEIVE_LIMITS.maxContentUnits
  }
  if (msg.type === 'file') {
    return typeof msg.data === 'string' && optionalString(msg.filename, 1024) && optionalString(msg.mimeType, 255)
  }
  return true
}
