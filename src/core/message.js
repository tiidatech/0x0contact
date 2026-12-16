// メッセージフォーマット（モバイル版と共通）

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

export function parseMessage(raw) {
  try {
    const msg = JSON.parse(raw.toString())
    if (!msg.version || !msg.type) return null
    return msg
  } catch {
    return null
  }
}
