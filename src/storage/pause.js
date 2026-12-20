import fs from 'fs'
import { dataPath, ensurePrivateDir, writePrivateAtomic, DATA_DIR } from './home.js'

// `c0x0 pause <duration>`: a running `c0x0 listen` stops receiving until `until` (or until
// `c0x0 resume` removes the file), but keeps running and keeps the receiver lock, so a watchdog that
// restarts a listen it thinks dead, or another receiver, does not take over meanwhile. A file
// rather than a signal: the pause outlives the process, and a listen started meanwhile waits too.
// { until, since } in ms.
const FILE = dataPath('paused.json')

export const MIN_PAUSE_MS = 60_000
export const MAX_PAUSE_MS = 24 * 3_600_000
export const PAUSE_HINT = 'a duration from 1m up to 24h, such as 10m or 1h'

const UNIT_MS = { m: 60_000, h: 3_600_000 }

// Milliseconds of a pause such as 10m or 1h, from 1m up to 24h; null when it is not one.
export function pauseMs(value) {
  const match = typeof value === 'string' ? /^([1-9]\d*)(m|h)$/.exec(value.trim().toLowerCase()) : null
  if (!match) return null
  const ms = Number(match[1]) * UNIT_MS[match[2]]
  return ms >= MIN_PAUSE_MS && ms <= MAX_PAUSE_MS ? ms : null
}

// The pause in force, or null: none, over, or a file that cannot be read (receiving is what a
// home does unless told plainly otherwise). Never writes, so `status` can call it.
export function read(now = Date.now()) {
  let pause
  try { pause = JSON.parse(fs.readFileSync(FILE, 'utf8')) } catch { return null }
  if (!pause || !Number.isFinite(pause.until) || pause.until <= now) return null
  return { until: pause.until, since: Number.isFinite(pause.since) ? pause.since : null }
}

// Pause for `ms` from now (a pause already in force is replaced).
export function pause(ms, now = Date.now()) {
  ensurePrivateDir(DATA_DIR)
  const value = { until: now + ms, since: now }
  writePrivateAtomic(FILE, JSON.stringify(value) + '\n')
  return value
}

// Ends the pause; true when one was in force.
export function resume() {
  const was = read()
  try { fs.unlinkSync(FILE) } catch (error) { if (error.code !== 'ENOENT') throw error }
  return !!was
}

// 14:05, or "tomorrow 14:05": a pause is never longer than a day.
export function untilText(until, now = Date.now()) {
  const time = new Date(until).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })
  return new Date(until).toDateString() === new Date(now).toDateString() ? time : `tomorrow ${time}`
}

// What a paused listen says, once when it pauses and again if the pause is changed.
export const pausedLine = pause => `// paused until ${untilText(pause.until)}. c0x0 resume to receive again now`
