import { spawn } from 'child_process'
import { createHash, randomUUID } from 'crypto'
import chalk from 'chalk'
import { deviceCode } from '../core/peer-name.js'
import { frameId } from '../core/legacy-ack.js'
import { printable } from '../core/terminal-text.js'
import { labelText } from '../core/label.js'
import { redactEvent } from '../core/redact.js'

// How `c0x0 listen` hands on each message it receives:
// - to people: one line, as before
// - --json: one JSON object per line on stdout (the // lines go to stderr); with --redact, the
//   address (`from`) and our own PIN (`pin`) in it are tags (core/redact.js)
// - --exec "<command>": the command runs once per message, through the shell, with the same JSON
//   object on its stdin and ZX0_EVENT=message in its environment. The message is never put in the
//   command line, so nothing in it can change what runs. One at a time, in order; a command that
//   takes longer than EXEC_TIMEOUT_MS is stopped, and its exit code or output change nothing here.
//   With a `journal` (storage/exec-pending.js), each message is kept there before it runs and
//   leaves once its command finished or was stopped for taking too long, so one that did not get
//   to run (listen killed, or another command received it) runs later: runPending().
export const EXEC_TIMEOUT_MS = 60_000

// The shell runs in a process group of its own (not on Windows, where there is none), so stopping
// it also stops what it started: a `sleep` left behind would keep listen's stdout open, and whoever
// reads it would never see the end.
const GROUPS = process.platform !== 'win32'

function kill(child) {
  if (child.exitCode !== null || child.signalCode !== null) return
  try {
    if (GROUPS) process.kill(-child.pid, 'SIGKILL')
    else child.kill('SIGKILL')
  } catch {
    try { child.kill('SIGKILL') } catch {}
  }
}

// One JSON object a line. U+2028/U+2029 are escaped too: JSON allows them raw, but some line
// readers (Node's readline among them) end a line there.
export function jsonLine(value) {
  return JSON.stringify(value).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029') + '\n'
}

export function createReporter({ json = false, redact = false, exec = null, log = line => console.log(line), warn = line => process.stderr.write(line + '\n'), timeoutMs = EXEC_TIMEOUT_MS, journal = null } = {}) {
  const command = typeof exec === 'string' && exec.trim() ? exec : null
  let chain = Promise.resolve()
  let waiting = 0 // runs queued or running
  let running = null
  let stopped = false
  const queued = new Set() // ids of the messages queued or running here, so none runs twice

  // Resolves 'done' (finished, or could not start), 'timeout' or 'stopped' (with listen).
  function run(event) {
    if (stopped) return Promise.resolve('stopped')
    return new Promise((resolve) => {
      let outcome = 'done'
      let child
      try {
        child = spawn(command, {
          shell: true,
          detached: GROUPS,
          windowsHide: true,
          // with --json, what the command prints goes to stderr: stdout stays one JSON object a line
          stdio: ['pipe', json ? 2 : 'inherit', 'inherit'],
          env: { ...process.env, ZX0_EVENT: 'message' }
        })
      } catch {
        warn('// --exec could not start')
        return resolve('done')
      }
      running = child
      child.stoppedWithListen = () => { outcome = 'stopped' }
      const timer = setTimeout(() => {
        warn(`// --exec still running after ${Math.round(timeoutMs / 1000)} s: stopped`)
        outcome = 'timeout'
        kill(child)
      }, timeoutMs)
      timer.unref?.()
      const done = () => {
        clearTimeout(timer)
        if (running === child) running = null
        resolve(outcome)
      }
      child.on('error', () => { warn('// --exec could not start'); done() })
      child.on('close', (code) => {
        if (code) warn(`// --exec exited with ${code}`)
        done()
      })
      child.stdin.on('error', () => {})
      child.stdin.end(jsonLine(event)) // one line, as --json writes it
    })
  }

  // Whatever way listen ends, a command it started does not outlive it.
  process.on('exit', () => { if (running) kill(running) })

  function enqueue(event) {
    const id = typeof event?.id === 'string' ? event.id : null
    if (id && queued.has(id)) return false
    if (id) queued.add(id)
    waiting++
    chain = chain.then(() => run(event)).then((outcome) => {
      // A command stopped with listen ran for nothing: it stays, and runs at the next start.
      if (journal && id && outcome !== 'stopped') journal.remove(id)
    }).finally(() => {
      waiting--
      if (id) queued.delete(id)
    })
    return true
  }

  function report({ line, event }) {
    // --redact is for what is printed (kept in logs); --exec gets the address, to answer with.
    if (json) process.stdout.write(jsonLine(redact ? redactEvent(event) : event))
    else log(line)
    if (command) {
      // Kept before the sender is told it arrived (report is called from store()).
      journal?.add(event)
      enqueue(event)
    }
  }

  // What is still in the journal (received while no `listen --exec` ran, or before this one was
  // killed) runs now, oldest first; `wanted(event)` picks. Not printed again. Returns how many.
  report.runPending = (wanted = () => true) => {
    if (!command || !journal || stopped) return 0
    let n = 0
    for (const entry of journal.list()) {
      if (wanted(entry.event) && enqueue(entry.event)) n++
    }
    return n
  }

  // The messages already received were ACKed, so their sender will not send them again: on stop,
  // the commands still to run for them run first, for up to `ms` in all. Then the one running, if
  // any, is stopped with everything it started, and the rest are skipped (with a journal they
  // stay there, and run at the next start).
  report.pending = () => waiting
  report.drain = async (ms = timeoutMs) => {
    let timer
    await Promise.race([chain, new Promise(resolve => { timer = setTimeout(resolve, ms) })])
    clearTimeout(timer)
    report.stop()
  }
  report.stop = () => {
    stopped = true
    if (running) {
      running.stoppedWithListen()
      kill(running)
    }
  }
  return report
}

// The object --exec gets on stdin and --json prints, for a message on one of my PINs. `id` is this
// message's own in this home (eventIds below): a resend, or the same message kept by `chat` and
// seen again by `listen`, has the same, so a command that may run twice for one message can tell.
// `key` (public PINs): the requester's key as `c0x0 approve` takes it.
// `pinProof`: on a direct PIN, how the device was first let in (sender.pin_proof in MCP).
export function pinMessageEvent({ pin, msg, name, pubKeyHex, pinProof }) {
  const isPublic = pin.type === 'lobby'
  return {
    ...eventIds(`pin:${pin.value}`, pubKeyHex, msg),
    type: msg.type,
    via: isPublic ? 'public_pin' : 'pin',
    pin: pin.value,
    pin_label: pin.label || '',
    ...(name ? { claimed_name: name } : {}),
    ...(pubKeyHex ? { device: deviceCode(pubKeyHex) } : {}),
    ...(isPublic && pubKeyHex ? { key: pubKeyHex.slice(0, 16) } : {}),
    ...(pinProof && !isPublic ? { pin_proof: pinProof } : {}),
    ...content(msg),
    received_at: new Date().toISOString()
  }
}

// The same, for a message from an address I wrote to: `from` is that address, which `c0x0 send`
// takes as it is.
export function contactMessageEvent({ address, label, name, key, msg, timestamp }) {
  return {
    ...eventIds(`contact:${address}`, key, msg),
    type: msg.type,
    via: 'contact',
    from: address,
    contact_label: label || '',
    ...(name ? { claimed_name: name } : {}),
    ...(key ? { device: deviceCode(key) } : {}),
    ...content(msg),
    received_at: new Date(timestamp || Date.now()).toISOString()
  }
}

// What `chat` and `pipe` receive, as listen would hand it on: on my own PIN, or from the address
// they were opened on.
export function receivedEvent({ localPin, address, label, name, pubKeyHex, msg }) {
  return localPin
    ? pinMessageEvent({ pin: localPin, msg, name, pubKeyHex })
    : contactMessageEvent({ address, label, name, key: pubKeyHex, msg })
}

// The engine's contact.message.received (send, queue --send, listen) as --exec gets it.
export function contactEventOf(event, contact) {
  return contactMessageEvent({
    address: `${contact.theirNumber}/${contact.theirPin}`,
    label: contact.label,
    name: event.claimedName,
    key: event.peer?.key,
    msg: { type: 'message', id: event.data?.messageId, content: event.data?.content ?? '' },
    timestamp: event.data?.timestamp
  })
}

// `id`, and `sender_id` when the sender gave one. The sender picks its frame ids, and another
// sender (on another PIN, another address, or another device) may pick the same: `id` is that id
// scoped to where it came (the PIN, or the address written to) and the device that sent it, as 32
// hex characters of a SHA-256. Unique per message, and the same each time the same message comes.
// A message without a frame id (older senders) gets a random one: it cannot be told apart from a
// resend of itself, so its command may run again for a resend. Journal entries written before this
// (1.9.5) keep the id they were written with (the sender's own) and still run once.
function eventIds(channel, deviceKey, msg) {
  const senderId = frameId(msg)
  if (!senderId) return { id: randomUUID() }
  const id = createHash('sha256')
    .update(['0x0-exec-id-v1', channel.toLowerCase(), String(deviceKey || '').toLowerCase(), senderId].join('\n'))
    .digest('hex').slice(0, 32)
  return { id, sender_id: senderId }
}

function content(msg) {
  return msg.type === 'file'
    ? { filename: msg.filename || 'file', mime_type: msg.mimeType || null }
    : { content: msg.content ?? '' }
}

// The line for a message from a contact (the engine's contact.message.received), as `listen`
// prints it and as `send` / `queue --send` print what arrives while they are connected: the name
// they gave themselves only next to their address and device code, and no control characters.
export function contactMessageLine(event, contact) {
  const time = new Date(event.data?.timestamp || Date.now()).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })
  const key = event.peer?.key
  const label = `[${labelText(contact.label) || `${contact.theirNumber}/${contact.theirPin}`}]` +
    (event.claimedName && key ? ` ~${event.claimedName} (${deviceCode(key)})` : '')
  return chalk.gray(`[${time}] ${label}: `) + chalk.hex('#aaaaaa')(printable(event.data?.content, { block: true }))
}
