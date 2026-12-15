import crypto from 'crypto'

const NUMBER_RE = /^0x0-\d{3}-\d{4}-\d{4}$/
const PIN_RE = /^[0-9a-f]{4,16}$/
const HEX_32_RE = /^[0-9a-f]{64}$/
const CHANNEL_CONTEXT = '0x0:notify:channel:v2'
const OWNER_CONTEXT = '0x0:notify:owner:v2'

export function createNotificationOwnerKey(randomBytes = crypto.randomBytes) {
  const key = randomBytes(32).toString('hex')
  if (!HEX_32_RE.test(key)) throw new Error('notification owner key generator did not return 32 bytes')
  return key
}

export function notificationChannelId(number, pin) {
  if (!NUMBER_RE.test(number) || !PIN_RE.test(pin)) {
    throw new Error('invalid notification channel input')
  }
  return crypto
    .createHash('sha256')
    .update(`${CHANNEL_CONTEXT}:${number}:${pin}`)
    .digest('hex')
}

export function notificationOwnerToken(ownerKey, channelId) {
  if (!HEX_32_RE.test(ownerKey) || !HEX_32_RE.test(channelId)) {
    throw new Error('invalid notification owner token input')
  }
  return crypto
    .createHmac('sha256', Buffer.from(ownerKey, 'hex'))
    .update(`${OWNER_CONTEXT}:${channelId}`)
    .digest('hex')
}
