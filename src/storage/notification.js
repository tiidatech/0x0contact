import fs from 'fs'
import path from 'path'
import os from 'os'
import { createNotificationOwnerKey } from '../core/notification-capability.js'

const FILE = path.join(os.homedir(), '.0x0', 'notification.json')
const HEX_32_RE = /^[0-9a-f]{64}$/
const PLATFORMS = new Set(['android', 'ios'])

function invalidNotificationState(cause) {
  const error = new Error(`invalid notification state: ${FILE}`)
  error.code = 'INVALID_NOTIFICATION_STATE'
  if (cause) error.cause = cause
  return error
}

function validate(state) {
  const hasPushToken = typeof state?.pushToken === 'string' && state.pushToken.length >= 1 && state.pushToken.length <= 512
  const isDisabled = state?.pushToken === null && state?.platform === null
  if (!state || typeof state !== 'object' || Array.isArray(state) ||
      state.schemaVersion !== 1 || !HEX_32_RE.test(state.ownerKey) ||
      (!isDisabled && (!hasPushToken || !PLATFORMS.has(state.platform))) || !Array.isArray(state.channels) ||
      state.channels.some(channel => typeof channel !== 'string' || !HEX_32_RE.test(channel))) {
    throw invalidNotificationState()
  }
  return state
}

export function load() {
  if (!fs.existsSync(FILE)) return null
  try {
    return validate(JSON.parse(fs.readFileSync(FILE, 'utf8')))
  } catch (error) {
    if (error?.code === 'INVALID_NOTIFICATION_STATE') throw error
    throw invalidNotificationState(error)
  }
}

function save(state) {
  validate(state)
  fs.mkdirSync(path.dirname(FILE), { recursive: true, mode: 0o700 })
  fs.writeFileSync(FILE, JSON.stringify(state, null, 2), { mode: 0o600 })
  return state
}

export function setPushToken(pushToken, platform) {
  const existing = load()
  return save({
    schemaVersion: 1,
    ownerKey: existing?.ownerKey ?? createNotificationOwnerKey(),
    pushToken,
    platform,
    channels: existing?.channels ?? []
  })
}

export function setChannels(channels) {
  const state = load()
  if (!state) return null
  return save({ ...state, channels: [...new Set(channels)] })
}

export function disable() {
  const state = load()
  if (!state) return null
  return save({ ...state, pushToken: null, platform: null })
}
