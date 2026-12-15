import { notificationChannelId, notificationOwnerToken } from './notification-capability.js'
import * as identityStore from '../storage/identity.js'
import * as pinsStore from '../storage/pins.js'
import * as notificationStore from '../storage/notification.js'

const WORKERS_URL = 'https://0x0-notification.tiidatech.workers.dev'
// Push notifications are not released (docs/0x0-release-fixes.md C1), so the CLI
// registers and notifies only when ZX0_NOTIFY=on. Otherwise nothing about your
// contacts or traffic goes to the service; the one exception is deleting
// registrations an earlier opt-in left behind.
const ENABLED = () => process.env.ZX0_NOTIFY === 'on'
const MAX_TIMER_DELAY_MS = 2_147_000_000
let syncQueue = Promise.resolve()
let expiryTimer = null

function scheduleExpirySync(fetchImpl) {
  if (expiryTimer) clearTimeout(expiryTimer)
  expiryTimer = null

  const now = Date.now()
  const nextExpiry = pinsStore.loadAll()
    .filter(pin => pin.isActive && Number.isFinite(pin.expiresAt) && pin.expiresAt > now)
    .reduce((next, pin) => Math.min(next, pin.expiresAt), Infinity)
  if (!Number.isFinite(nextExpiry)) return

  expiryTimer = setTimeout(
    () => queueNotificationSync(fetchImpl),
    Math.min(Math.max(nextExpiry - now + 50, 1), MAX_TIMER_DELAY_MS)
  )
}

async function request(path, method, body, fetchImpl = fetch, requireAcceptance = true) {
  if (!ENABLED() && method !== 'DELETE') return false
  try {
    const response = await fetchImpl(`${WORKERS_URL}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: 2, ...body })
    })
    if (!response.ok) return false
    if (!requireAcceptance) return true
    const result = await response.json()
    return result?.accepted === true
  } catch {
    return false
  }
}

export async function syncNotificationRegistrations(fetchImpl = fetch) {
  const state = notificationStore.load()
  if (!state) return

  const identity = identityStore.load()
  if (!identity) return

  const desired = new Set(
    ENABLED() && state.pushToken
      ? pinsStore.getActive().map(pin => notificationChannelId(identity.number, pin.value))
      : []
  )
  const retained = new Set(state.channels)

  for (const channelId of state.channels) {
    if (desired.has(channelId)) continue
    const removed = await request('/register', 'DELETE', {
      channelId,
      ownerToken: notificationOwnerToken(state.ownerKey, channelId)
    }, fetchImpl)
    if (removed) retained.delete(channelId)
  }

  if (ENABLED() && state.pushToken && state.platform) {
    for (const channelId of desired) {
      const registered = await request('/register', 'POST', {
        channelId,
        ownerToken: notificationOwnerToken(state.ownerKey, channelId),
        token: state.pushToken,
        platform: state.platform
      }, fetchImpl)
      if (registered) retained.add(channelId)
    }
  }

  notificationStore.setChannels([...retained])
  if (ENABLED()) scheduleExpirySync(fetchImpl)
}

export function queueNotificationSync(fetchImpl = fetch) {
  syncQueue = syncQueue
    .catch(() => {})
    .then(() => syncNotificationRegistrations(fetchImpl))
    .catch(() => {})
  return syncQueue
}

export function notifyRecipient(number, pin, fetchImpl = fetch) {
  let channelId
  try {
    channelId = notificationChannelId(number, pin)
  } catch {
    return Promise.resolve(false)
  }
  return request('/notify', 'POST', { channelId }, fetchImpl, false)
}
