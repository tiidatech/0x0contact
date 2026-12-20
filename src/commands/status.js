import chalk from 'chalk'
import * as identityStore from '../storage/identity.js'
import * as pinsStore from '../storage/pins.js'
import * as contactsStore from '../storage/contacts.js'
import * as queueStore from '../storage/queue.js'
import * as execPending from '../storage/exec-pending.js'
import * as receiverLock from '../storage/receiver-lock.js'
import * as receiverStatus from '../storage/receiver-status.js'
import * as pauseStore from '../storage/pause.js'
import { publicRelays, relayUrl } from '../core/relay-setting.js'
import { isShortPin, shortPinsText } from '../core/short-pins.js'

const gray = line => console.log(chalk.gray(line))

// `c0x0 pause 30m`: a running `c0x0 listen` stops receiving within a few seconds and goes on by
// itself when the time is up. Asked for by an AI whose watchdog restarted the listen it had
// stopped to try something: paused, it keeps running and keeps the home, so nothing restarts it.
export function cmdPause(duration) {
  const ms = pauseStore.pauseMs(duration)
  if (ms === null) {
    gray(`// pause for ${pauseStore.PAUSE_HINT}`)
    process.exitCode = 1
    return
  }
  const pause = pauseStore.pause(ms)
  gray(`// paused until ${pauseStore.untilText(pause.until)}. c0x0 resume to receive again now`)
  const lock = receiverLock.holder()
  if (lock && lock.command === 'listen') gray(`// c0x0 listen (pid ${lock.pid}) stops receiving within a few seconds, and keeps running`)
  else if (lock) gray(`// only c0x0 listen pauses: c0x0 ${lock.command} (pid ${lock.pid}) keeps receiving`)
  else gray('// a c0x0 listen started before then waits too')
}

export function cmdResume() {
  const was = pauseStore.resume()
  gray(was ? '// resumed. a running c0x0 listen receives again within a few seconds' : '// not paused')
}

// What `c0x0 status` reports. Counts and states only: never a number, PIN, address or message, so
// it can go into a log or to whoever looks after the machine. Reads files; joins no network, and
// works next to a running receiver.
export function statusReport(now = Date.now()) {
  const count = (fn) => { try { return fn().length } catch { return null } } // null: damaged file
  let initialized = false
  try { initialized = !!identityStore.load() } catch {}

  const found = receiverLock.inspect()
  const receiver = found?.lock
    ? { running: found.live, stale: !found.live, command: found.lock.command ?? null, pid: found.lock.pid ?? null, startedAt: found.lock.startedAt ?? null }
    : { running: false, stale: !!found } // a lock file that cannot be read is no receiver either

  const beat = receiverStatus.read()
  const heartbeat = beat ? {
    pid: beat.pid ?? null,
    at: beat.at,
    ageMs: Math.max(0, now - beat.at),
    // Written by the receiver running now (and not left by one that stopped).
    current: receiver.running && beat.pid === receiver.pid,
    network: beat.network ?? null,
    relaysOnly: !!beat.relaysOnly,
    connected: Number.isFinite(beat.connected) ? beat.connected : null,
    lastConnectedAt: Number.isFinite(beat.lastConnectedAt) ? beat.lastConnectedAt : null,
    paused: !!beat.paused,
    publicRelays: typeof beat.publicRelays === 'boolean' ? beat.publicRelays : null,
    relay: typeof beat.relay === 'boolean' ? beat.relay : null
  } : null
  // Whether public relays or a relay are used: the running receiver's own setting when it told it,
  // else this command's environment (it may differ from the receiver's).
  const fromReceiver = heartbeat?.current && heartbeat.publicRelays !== null

  return {
    initialized,
    receiver,
    paused: pauseStore.read(now),
    pins: count(() => pinsStore.getActive()),
    shortPins: count(() => pinsStore.getActive().filter(isShortPin)),
    contacts: count(() => contactsStore.loadAll()),
    publicRelays: fromReceiver ? heartbeat.publicRelays : !!publicRelays(),
    relay: fromReceiver ? heartbeat.relay : !!relayUrl(),
    queue: count(() => queueStore.loadAll()),
    execPending: count(() => execPending.list()),
    heartbeat
  }
}

const ago = ms => ms < 60_000 ? `${Math.round(ms / 1000)} s ago` : ms < 3_600_000 ? `${Math.round(ms / 60_000)} min ago` : `${Math.round(ms / 3_600_000)} h ago`
const counted = (n, what) => n === null ? `${what}: damaged file` : `${n} ${what}`

export function cmdStatus({ json = false } = {}) {
  const report = statusReport()
  if (json) {
    console.log(JSON.stringify(report))
    return
  }
  if (!report.initialized) gray('// not initialized. run: c0x0 init')
  const { receiver, heartbeat } = report
  if (receiver.running) gray(`// receiver: c0x0 ${receiver.command} (pid ${receiver.pid})`)
  else gray(receiver.stale ? '// receiver: none (one stopped without cleaning up; the next one takes over)' : '// receiver: none')
  if (report.paused) gray(`// paused until ${pauseStore.untilText(report.paused.until)}`)
  if (heartbeat?.current) {
    const network = heartbeat.paused ? 'paused' : `network ${heartbeat.network}${heartbeat.relaysOnly ? ' (public relays only)' : ''}, ${heartbeat.connected} connected`
    gray(`// ${network}, last heartbeat ${ago(heartbeat.ageMs)}`)
  }
  gray(`// ${counted(report.pins, 'active pin(s)')}, ${counted(report.contacts, 'contact(s)')}`)
  if (report.shortPins) gray(shortPinsText(report.shortPins))
  gray(`// ${counted(report.queue, 'queued message(s)')}, ${counted(report.execPending, '--exec run(s) pending')}`)
  gray(`// public relays ${report.publicRelays ? 'on' : 'off'}${report.relay ? ', through a relay (ZX0_RELAY)' : ''}`)
}
