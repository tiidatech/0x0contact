// Sender side of opt-in push (docs/adr/0011, P0.3): ask the relay to show a generic alert on
// a peer that gave me its capability. The CLI never registers for notifications itself.
// Off unless ZX0_PUSH=on: the relay is a preview until its independent review (C1).
// ZX0_PUSH_RELAY overrides the relay URL.
// When the peer's push-cap frame asked for a preview, the notify carries `payload`: the newest
// waiting message (or only the peer's tag) sealed to the peer's device (push-preview.js). The
// relay and Apple/Google only see ciphertext.

import sodium from 'sodium-native'
import { notifyRequestFor } from './push-cap.js'
import { createSodiumPreviewCrypto, previewPayloadFor } from './push-preview.js'

const previewCrypto = createSodiumPreviewCrypto(sodium, { alloc: n => Buffer.alloc(n) })

// Preview relay. One constant; switch here for the production relay.
export const PUSH_RELAY_URL = 'https://0x0-notification-preview.tiidatech.workers.dev'

export function pushSendingEnabled(env = process.env) {
  return String(env.ZX0_PUSH ?? '').toLowerCase() === 'on'
}

export function pushRelayUrl(env = process.env) {
  const value = env.ZX0_PUSH_RELAY
  if (typeof value === 'string' && /^https?:\/\/[^\s]+$/.test(value)) return value.replace(/\/+$/, '')
  return PUSH_RELAY_URL
}

// Fire-and-forget; the relay's answer is the same whatever happened, so it is ignored.
// `preview`: the peer's stored entry ({ preview, pk, tag }); `text`: the newest waiting message.
export function sendNotify(cap, { fetchImpl = globalThis.fetch, env = process.env, preview = null, text = '' } = {}) {
  if (!pushSendingEnabled(env) || typeof fetchImpl !== 'function') return false
  let payload = null
  try { payload = previewPayloadFor(previewCrypto, preview, text) } catch {}
  const request = notifyRequestFor(cap, payload)
  if (!request) return false
  Promise.resolve()
    .then(() => fetchImpl(pushRelayUrl(env) + request.path, {
      method: request.method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request.body),
      signal: AbortSignal.timeout(10_000)
    }))
    .then(response => response?.body?.cancel?.())
    .catch(() => {})
  return true
}
