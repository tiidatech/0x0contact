import { randomUUID } from 'crypto'
import { createSwarm, keepAnnounced, openChannel } from '../core/swarm.js'
import { combineStates } from '../core/network-check.js'
import { publicRelays } from '../core/relay-setting.js'
import { channelSecret } from '../core/channel.js'
import { pinProof } from '../core/pin-proof.js'
import { createMessage, createFileMessage, parseMessage } from '../core/message.js'
import { mayKeepFrom, roomForRequester } from '../core/public-pin-intake.js'
import { RECEIVE_LIMITS } from '../core/receive-limits.js'
import { KEY_RE, queueReply, replySender } from '../core/lobby-replies.js'
import { createAckSender, isFrameId, receiveFrame } from '../core/legacy-ack.js'
import { generatePin, PIN_LENGTH } from '../core/pin.js'
import { scheduleAt, parseExpiry, durationMs } from '../core/expiry.js'
import { NUMBER_RE, PIN_RE, normalizeNumber, normalizePin } from '../core/uri.js'
import { admitPeer } from '../core/peer-gate.js'
import { LABEL_MAX, cleanLabel } from '../core/label.js'
import { cleanFilename, cleanMimeType } from '../core/file-name.js'
import * as trustStore from '../storage/trust.js'

const { CONSENT } = trustStore
import { createNotifyScheduler, parsePushCapFrame } from '../core/push-cap.js'
import { pushSendingEnabled, sendNotify } from '../core/push-notify.js'
import * as identityStore from '../storage/identity.js'
import * as pinsStore from '../storage/pins.js'
import * as messagesStore from '../storage/messages.js'
import * as contactsStore from '../storage/contacts.js'
import * as queueStore from '../storage/queue.js'
import * as seenIds from '../storage/seen-legacy.js'
import * as pushCaps from '../storage/push-caps.js'
import * as pushWoken from '../storage/push-woken.js'
import { parseNameFrame, writeName } from '../core/peer-name.js'
import * as peerNames from '../storage/peer-names.js'
import { myName } from '../storage/profile.js'


// A label as the CLI takes it (one line, no control characters), cut to LABEL_MAX as before; one
// that breaks the rules is null (nothing changes), or no label on something new.
function validateLabel(v) {
  return typeof v === 'string' ? cleanLabel([...v].slice(0, LABEL_MAX).join('')) : ''
}
function validateNumber(v) {
  return typeof v === 'string' && NUMBER_RE.test(v) ? v : null
}
function validatePin(v) {
  return typeof v === 'string' && PIN_RE.test(v) ? v : null
}
function validateContent(v) {
  return typeof v === 'string' && v.length <= 65536 ? v : null
}
// A PIN lifetime: none (also when left out), once, or a duration such as 24h up to 52w (as the
// CLI and the MCP tool take it); null otherwise.
function validateExpiry(v) {
  if (v === undefined || v === null || v === '') return 'none'
  return typeof v === 'string' && (v === 'none' || v === 'once' || durationMs(v) !== null) ? v : null
}
// An id of a PIN or contact, as the stores make them (a UUID): text of a sane length, or absent.
function validId(v) {
  return v === undefined || v === null || (typeof v === 'string' && v.length > 0 && v.length <= 64)
}
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/

// A file that arrived, as it is kept and told: its name and type only, both cleaned (file-name.js).
// The body is not kept and not handed on: nothing here shows or saves it.
function receivedFile(msg) {
  const mimeType = cleanMimeType(msg.mimeType)
  return { filename: cleanFilename(msg.filename), ...(mimeType ? { mimeType } : {}) }
}

// Hello timeouts must not keep a short-lived process (the MCP server, tests) alive.
function unrefTimer(fn, ms) {
  const timer = setTimeout(fn, ms)
  timer?.unref?.()
  return timer
}

// After a contact's connection dropped or another device answered, look again: these waits, then
// the last one repeated, until the known device is connected.
const LOOKUP_MS = [2000, 5000, 15_000, 30_000, 60_000, 120_000, 300_000]
// A contact this process keeps waiting for (listenAll) is looked for at least this often: we only
// look on their address, never announce there, so a phone that opens the app (and announces) is
// found within about this long, and what it holds for us arrives then.
const WAITING_LOOKUP_MAX_MS = 30_000
// listenAll keeps waiting for contacts talked to (or added) within this long.
const RECENT_CONTACT_MS = 30 * 24 * 60 * 60_000

// A phone already woken for the messages waiting for it is not woken again for them for this long.
const REWAKE_MS = 60 * 60_000

// `accept(event)` (optional): asked about every received message before it is kept, with the
// event it is about to become ({ event: 'message.received' | 'lobby.message' |
// 'contact.message.received', ...payload }); false refuses it, so it is neither kept nor ACKed
// and stays waiting on the sender's side (the MCP server's inbox limits).
export function createApiHandler(ws, { accept = null } = {}) {
  const connections = new Map()        // pinId → { swarm, conn }
  const lobbyConnections = new Map()   // pinId → { swarm, conns: Map<pubKeyHex, conn> }
  const contactConnections = new Map() // contactId → { swarm, conn }
  const messageQueue = new Map()       // pinId → [{ id, content, timestamp }]
  const expiryTimers = new Map()
  const onceConsumed = new Set()
  // Outcome of own legacy messages that left the outbox (ADR 0010): localId → 'delivered'
  // (ACKed) or 'sent' (written to a peer without ACK support). Bounded; read by deliveryStatus.
  const outcomes = new Map()
  const pinSeenKey = pin => `pin:${pin.id}:${pin.valueHash}`
  const lobbySeenKey = (pin, shortKey) => `lobby:${pin.id}:${pin.valueHash}:${shortKey}`
  const contactSeenKey = contactId => `contact:${contactId}`

  // Opt-in push, sender side (docs/adr/0011): a peer that gave me its capability is asked to
  // be woken when a message for it is still waiting ~8 s later and it is not connected.
  const pushNotifier = createNotifyScheduler({
    capFor: channel => pushCaps.get(channel),
    isConnected: channel => !!channelEntry(channel)?.conn,
    oldestPending: channel => oldestPending(channel),
    // The peer's preview fields and the newest waiting message, sealed to the peer's device.
    send: (cap, channel) => {
      const sent = sendNotify(cap, { preview: pushCaps.entry(channel), text: newestPendingText(channel) })
      // For the one-shot commands (send, queue --send), which say that a phone was woken.
      if (sent) sendEvent('push.notified', { channel })
      return sent
    },
    enabled: () => pushSendingEnabled(),
    setTimer: unrefTimer,
    lastSent: channel => pushWoken.lastWoken(channel),
    recordSent: (channel, at) => pushWoken.recordWoken(channel, at)
  })

  // channel key ('pin:<id>:<valueHash>' or 'contact:<id>', as for seen ids) → connection entry
  function channelEntry(channel) {
    if (channel.startsWith('contact:')) return contactConnections.get(channel.slice('contact:'.length))
    const [, pinId, valueHash] = channel.split(':')
    const entry = connections.get(pinId)
    return entry?.pinValueHash === valueHash ? entry : null
  }

  // When the oldest message still waiting on a channel was queued, or null.
  function oldestPending(channel) {
    let items
    if (channel.startsWith('contact:')) {
      const contact = contactsStore.findById(channel.slice('contact:'.length))
      items = contact ? queueStore.loadAll().filter(i => i.type === 'contact' && i.theirNumber === contact.theirNumber && i.pin === contact.theirPin) : []
    } else {
      const [, pinId, valueHash] = channel.split(':')
      items = (messageQueue.get(pinId) || []).filter(item => item.pinValueHash === valueHash)
    }
    const times = items.map(i => i.timestamp).filter(Number.isFinite)
    return times.length ? Math.min(...times) : null
  }

  // The newest message still waiting on a channel, or ''.
  function newestPendingText(channel) {
    let items
    if (channel.startsWith('contact:')) {
      const contact = contactsStore.findById(channel.slice('contact:'.length))
      items = contact ? queueStore.loadAll().filter(i => i.type === 'contact' && i.theirNumber === contact.theirNumber && i.pin === contact.theirPin) : []
    } else {
      const [, pinId, valueHash] = channel.split(':')
      items = (messageQueue.get(pinId) || []).filter(item => item.pinValueHash === valueHash)
    }
    let newest = null
    for (const item of items) {
      if (typeof item.content === 'string' && Number.isFinite(item.timestamp) && (!newest || item.timestamp >= newest.timestamp)) newest = item
    }
    return newest ? newest.content : ''
  }

  function storePushCap(channel, msg) {
    pushCaps.apply(channel, parsePushCapFrame(msg))
  }

  // The name the device `key` gave itself on `channel` (docs/adr/0017): unchecked, '' if none.
  function claimedName(channel, key) {
    return key ? peerNames.get(channel, key) : ''
  }

  // A name frame from an admitted device: kept for that device, and told to the UI.
  function storeName(channel, key, msg, target) {
    if (peerNames.apply(channel, key, parseNameFrame(msg))) {
      sendEvent('peer.name', { ...target, key, claimedName: claimedName(channel, key) })
    }
  }

  // peer.status for a direct PIN ({ pinId }) or contact ({ contactId }). While another device
  // waits for a decision and the known one is away, that is the status: "changed", with the
  // waiting device as `peer`.
  function sendStatus(target, channelId, status, peer) {
    const other = status === 'connected' ? null : trustStore.waiting(channelId)
    if (other) sendEvent('peer.status', { ...target, status: 'changed', peer: { key: other.key, consent: CONSENT.unknown, keyChanged: true } })
    else sendEvent('peer.status', { ...target, status, ...(peer ? { peer } : {}) })
  }

  // Admit the known device, or say that another one was turned away. null: do not use `conn`.
  function admit(target, entry, conn, peerInfo) {
    const { peer, rejected, held, first } = admitPeer({ channelId: entry.channelId, conn, peerInfo })
    if (peer) return peer
    // first: no device is known there, and this one did not prove it knows the PIN.
    if (rejected) sendEvent('peer.waiting', { ...target, key: rejected, ...(first ? { first } : {}) })
    // Turned away without being the one that waits (another does, trust.js): no key to decide about.
    else if (held) sendEvent('peer.turned_away', { ...target, ...(first ? { first } : {}) })
    if (!entry.conn) sendStatus(target, entry.channelId, 'disconnected')
    return null
  }

  // One received message: asked of `accept`, kept with `append`, then told as `event`. Returns
  // false (not kept, so not ACKed) when refused or when it could not be written.
  function keep(event, payload, append) {
    if (accept) {
      try { if (accept({ event, ...payload }) === false) return false } catch { return false }
    }
    try { append() } catch { return false }
    sendEvent(event, payload)
    return true
  }

  function sendEvent(event, payload = {}) {
    if (ws.readyState !== ws.OPEN) return
    ws.send(JSON.stringify({ event, ...payload }))
  }

  function clearPinQueue(pinId, pinValueHash = null) {
    const suffix = pinValueHash === null ? '' : pinValueHash
    seenIds.dropPrefix(`pin:${pinId}:${suffix}`)
    seenIds.dropPrefix(`lobby:${pinId}:${suffix}`)
    pushCaps.dropPrefix(`pin:${pinId}:${suffix}`)
    pushWoken.forget(`pin:${pinId}:${suffix}`)
    peerNames.dropPrefix(`pin:${pinId}:${suffix}`)
    peerNames.dropPrefix(`lobby:${pinId}:${suffix}`)
    if (pinValueHash === null) {
      messageQueue.delete(pinId)
      queueStore.removeByPinId(pinId)
      return
    }
    const pending = messageQueue.get(pinId)
    if (pending) {
      const remaining = pending.filter(item => item.pinValueHash !== pinValueHash)
      if (remaining.length > 0) messageQueue.set(pinId, remaining)
      else messageQueue.delete(pinId)
    }
    queueStore.removeByPinValueHash(pinId, pinValueHash)
  }

  function clearAllPinQueues() {
    messageQueue.clear()
    queueStore.removeAllPinMessages()
    seenIds.dropPrefix('pin:')
    seenIds.dropPrefix('lobby:')
    pushCaps.dropPrefix('pin:')
    pushWoken.forget('pin:')
    peerNames.dropPrefix('pin:')
    peerNames.dropPrefix('lobby:')
  }

  async function destroyPinConnections(pinId) {
    const timer = expiryTimers.get(pinId)
    timer?.cancel()
    expiryTimers.delete(pinId)

    const direct = connections.get(pinId)
    if (direct) {
      connections.delete(pinId)
      direct.sender.close()
      await direct.swarm.destroy().catch(() => {})
      sendEvent('peer.status', { pinId, status: 'disconnected' })
    }

    const lobby = lobbyConnections.get(pinId)
    if (lobby) {
      lobbyConnections.delete(pinId)
      const peerKeys = [...lobby.conns.keys()]
      await lobby.swarm.destroy().catch(() => {})
      for (const pubKeyHex of peerKeys) {
        sendEvent('lobby.disconnected', { pinId, pubKeyHex })
      }
    }
  }

  async function destroyAllPinConnections() {
    const pinIds = new Set([...connections.keys(), ...lobbyConnections.keys()])
    for (const pinId of pinIds) await destroyPinConnections(pinId)
  }

  async function expirePin(pin) {
    const current = pinsStore.findById(pin.id)
    if (!current) {
      clearPinQueue(pin.id)
      await destroyPinConnections(pin.id)
      return
    }
    if (current.valueHash !== pin.valueHash) {
      clearPinQueue(pin.id, pin.valueHash)
      const direct = connections.get(pin.id)
      const lobby = lobbyConnections.get(pin.id)
      if (direct?.pinValueHash === pin.valueHash || lobby?.pinValueHash === pin.valueHash) {
        await destroyPinConnections(pin.id)
      }
      if (pinsStore.isActive(current) && !expiryTimers.has(pin.id)) schedulePinExpiry(current)
      sendEvent('inbox.list', { data: buildInbox() })
      return
    }
    if (pinsStore.isActive(current)) pinsStore.revoke(current.id)
    clearPinQueue(pin.id)
    await destroyPinConnections(pin.id)
    sendEvent('inbox.list', { data: buildInbox() })
  }

  async function consumeOnce(pin) {
    const onceKey = `${pin.id}:${pin.valueHash}`
    if (pin.expiry !== 'once' || onceConsumed.has(onceKey)) return
    onceConsumed.add(onceKey)
    await expirePin(pin)
  }

  function schedulePinExpiry(pin) {
    const previous = expiryTimers.get(pin.id)
    previous?.cancel()
    expiryTimers.delete(pin.id)
    if (!Number.isFinite(pin.expiresAt)) return

    const timer = scheduleAt(pin.expiresAt, () => {
      expiryTimers.delete(pin.id)
      void expirePin(pin)
    })
    expiryTimers.set(pin.id, timer)
  }

  // 起動時: ディスクキューを in-memory messageQueue に復元（TTL切れは自動除外）
  queueStore.purgeExpired()
  const activePins = new Map(pinsStore.getActive().map(pin => [pin.id, pin]))
  // Replies to a public PIN's requesters (with `peer`) stay on disk: lobby-replies.js sends them.
  for (const item of queueStore.loadAll().filter(i => i.type === 'pin' && i.pinId && !i.peer)) {
    const pin = activePins.get(item.pinId)
    if (!pin || item.pinValueHash !== pin.valueHash) {
      // Keep legacy or stale records on disk until their TTL expires. They
      // are never restored or sent automatically, and an explicit revoke or
      // rotate removes the associated PIN queue.
      continue
    }
    const pending = messageQueue.get(item.pinId) || []
    pending.push({ id: item.id, content: item.content, timestamp: item.timestamp, pinValueHash: item.pinValueHash })
    messageQueue.set(item.pinId, pending)
  }

  // 接続確立時に初期データを送信
  if (ws.readyState === ws.OPEN) {
    const initial = initData()
    if (initial) sendEvent('init', { data: initial })
  }

  // What a newly opened UI shows first, or null before `c0x0 init`.
  function initData() {
    const identity = identityStore.load()
    if (!identity) return null
    return { number: identity.number, relays: !!publicRelays(), inbox: buildInbox(), contacts: buildContacts(), prefs: { theme: 'dark' } }
  }

  // What another process of this home queued (send, approve) goes out on a connection held here:
  // their device keeps one connection per key, so the other process may not get one of its own.
  const stopQueueWatch = queueStore.watch(() => {
    for (const entry of contactConnections.values()) {
      if (entry.conn && trusted(entry)) entry.sender.flush(entry.conn)
    }
    for (const entry of lobbyConnections.values()) {
      for (const [key, conn] of entry.conns) entry.senders.get(key)?.flush(conn)
    }
  })

  // A command that fails (a bad value, a disk error) must not take the process down with it.
  ws.on('message', async (raw) => {
    let msg
    try { msg = JSON.parse(raw.toString()) } catch { return }
    try { await dispatch(msg) } catch {}
  })

  async function shutdown() {
    await destroyAllPinConnections()
    for (const contactId of [...contactConnections.keys()]) await closeContactConnection(contactId)
    for (const timer of expiryTimers.values()) timer.cancel()
    expiryTimers.clear()
    pushNotifier.close()
    stopQueueWatch()
  }

  ws.on('close', shutdown)

  // `reply` gets the answers meant only for whoever asked (a list, a chat opened), where several
  // UIs share this engine (the web server).
  async function dispatch(msg, { reply = sendEvent } = {}) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return
    const { cmd, pinId, content, label, expiry, key, value, type: pinType } = msg
    // What names a PIN or a contact is text, whatever the page (or anything else that holds the
    // session) sends: nothing below has to cope with an object or a number in its place.
    if (typeof cmd !== 'string' || !validId(pinId) || !validId(msg.contactId)) return

    switch (cmd) {
      case 'inbox.list':
        sendEvent('inbox.list', { data: buildInbox() })
        break

      case 'messages.list': {
        const pin = pinsStore.findById(pinId)
        if (!pin || !pinsStore.isActive(pin)) {
          if (pin) await expirePin(pin)
          return
        }
        if (pin.type === 'lobby') {
          reply('lobby.threads', { pinId, data: lobbyThreads(pin) })
        } else {
          reply('messages.list', { pinId, data: withQueued(messagesStore.list(pin.value), queuedForPin(pin)) })
        }
        await listen(pin)
        break
      }

      // A public PIN's requesters, without listening again (the sidebar of a page opened later).
      case 'lobby.list': {
        const pin = pinsStore.findById(pinId)
        if (!pin || pin.type !== 'lobby' || !pinsStore.isActive(pin)) return
        reply('lobby.threads', { pinId, data: lobbyThreads(pin) })
        break
      }

      // One requester's thread on a public PIN: what was said, and my replies still waiting.
      case 'lobby.thread': {
        const pin = pinsStore.findById(pinId)
        if (!pin || pin.type !== 'lobby' || !pinsStore.isActive(pin)) return
        const shortKey = typeof msg.pubKeyHex === 'string' && /^[0-9a-f]{16}/.test(msg.pubKeyHex) ? msg.pubKeyHex.slice(0, 16) : null
        if (!shortKey) return
        const waiting = queuedForPin(pin).filter(i => typeof i.peer === 'string' && i.peer.startsWith(shortKey))
        reply('lobby.thread.messages', {
          pinId, shortKey, pubKeyHex: requesterKey(pin, shortKey),
          data: withQueued(messagesStore.list(pin.value, 100, shortKey), waiting)
        })
        break
      }

      case 'message.send': {
        const pin = pinsStore.findById(pinId)
        if (!pin || !pinsStore.isActive(pin)) {
          if (pin) await expirePin(pin)
          return
        }
        const safeContent = validateContent(content)
        if (!safeContent) return
        const localId = isFrameId(msg.localId) ? msg.localId : randomUUID()

        // A public PIN: to one requester (its full key). The requester stays on this PIN, no move
        // to another one (ADR 0013, 3). The reply waits in the outbox until they are connected.
        if (pin.type === 'lobby') {
          // A page opened later knows a requester by its thread (the first 16 characters).
          const pubKeyHex = requesterKey(pin, msg.pubKeyHex)
          if (!pubKeyHex) return
          let lobbyEntry = lobbyConnections.get(pinId)
          if (lobbyEntry && lobbyEntry.pinValueHash !== pin.valueHash) {
            await destroyPinConnections(pinId)
            lobbyEntry = null
          }
          // Replying to a requester is what approves them.
          // One who was denied stays denied, connected or not.
          const peer = lobbyEntry?.peers.get(pubKeyHex)
          if (peer?.consent === CONSENT.denied || requesterConsent(pin, pubKeyHex) === CONSENT.denied) return
          if (peer) {
            if (peer.consent !== CONSENT.allowed) setConsent({ pinId, pubKeyHex, expectedKey: pubKeyHex, consent: CONSENT.allowed })
          } else {
            trustStore.set(`${lobbyChannelId(pin)}:${pubKeyHex}`, pubKeyHex, CONSENT.allowed)
          }
          const queued = queueReply(pin, pubKeyHex, safeContent, localId)
          // Shown in the requester's thread at once, as queued until they confirm it.
          sendEvent('message.queued', { pinId, localId, pubKeyHex, shortKey: pubKeyHex.slice(0, 16), data: { content: safeContent, isMine: true, timestamp: queued.timestamp, status: 'queued' } })
          const conn = lobbyEntry?.conns.get(pubKeyHex)
          if (conn) lobbyEntry.senders.get(pubKeyHex)?.flush(conn)
          return { status: deliveryStatus(localId), localId }
        }

        // 通常PIN
        let entry = connections.get(pinId)
        if (entry && entry.pinValueHash !== pin.valueHash) {
          await destroyPinConnections(pinId)
          entry = null
        }
        // Never write to a peer this channel does not trust (key changed or not allowed).
        if (entry?.conn && !trusted(entry)) return { status: 'untrusted', peer: entry.peer }
        // Always through the outbox: it stays queued until the peer ACKs it (ADR 0010).
        const queued = queueStore.append({ type: 'pin', pinId, pinValueHash: pin.valueHash, content: safeContent, localId })
        const pending = messageQueue.get(pinId) || []
        pending.push({ id: queued.id, content: safeContent, timestamp: queued.timestamp, pinValueHash: pin.valueHash })
        messageQueue.set(pinId, pending)
        sendEvent('message.queued', { pinId, localId, data: { content: safeContent, isMine: true, timestamp: queued.timestamp, status: 'queued' } })
        pushNotifier.queued(pinSeenKey(pin))
        if (entry?.conn) entry.sender.flush(entry.conn)
        return { status: deliveryStatus(localId), localId }
      }

      case 'pin.create': {
        const safeExpiry = validateExpiry(expiry)
        if (!safeExpiry) return
        const { expiry: exp = 'none', expiresAt = null } = parseExpiry(safeExpiry)
        // A PIN of one's own choosing, if it is as long as made ones (pin.js).
        const requestedValue = value === undefined || value === null || value === '' ? null : (validatePin(value)?.length === PIN_LENGTH ? value : null)
        if (value !== undefined && value !== null && value !== '' && !requestedValue) return
        const pinValue = requestedValue || generatePin()
        const pin = pinsStore.create({ value: pinValue, label: validateLabel(label) ?? '', expiry: exp, expiresAt, type: pinType === 'lobby' ? 'lobby' : 'direct' })
        sendEvent('pin.created', { data: pin })
        sendEvent('inbox.list', { data: buildInbox() })
        await listen(pin)
        return pin
      }

      case 'pin.rotate': {
        const pin = pinsStore.findById(pinId)
        if (!pin || !pinsStore.isActive(pin)) {
          if (pin) await expirePin(pin)
          return
        }
        clearPinQueue(pin.id)
        await destroyPinConnections(pin.id)
        pinsStore.rotate(pin.id, generatePin())
        schedulePinExpiry(pinsStore.findById(pinId))
        const rotated = pinsStore.findById(pinId)
        sendEvent('pin.rotated', { pinId, data: rotated })
        sendEvent('inbox.list', { data: buildInbox() })
        await listen(rotated)
        break
      }

      // Allow or deny the connected or the waiting device; `expectedKey` is the key the user was shown.
      case 'peer.consent': {
        const { contactId, pubKeyHex, expectedKey, consent } = msg
        if (consent !== CONSENT.allowed && consent !== CONSENT.denied) return
        if (typeof expectedKey !== 'string' || !/^[0-9a-f]{16,64}$/.test(expectedKey)) return null
        const lobbyPin = !contactId && pinsStore.findById(pinId)
        if (lobbyPin?.type === 'lobby') {
          // A page opened later may know the requester by its thread only: the key it was shown.
          const full = requesterKey(lobbyPin, pubKeyHex)
          if (!full || typeof expectedKey !== 'string' || expectedKey.length < 16 || !full.startsWith(expectedKey)) return null
          const peer = setConsent({ pinId, pubKeyHex: full, expectedKey: full, consent })
          // Every open page drops a denied requester from its list.
          if (peer && consent === CONSENT.denied) sendEvent('lobby.threads', { pinId, data: lobbyThreads(lobbyPin) })
          return peer
        }
        if (!KEY_RE.test(expectedKey)) return null
        return setConsent({ pinId: contactId ? undefined : pinId, contactId, expectedKey, consent })
      }

      case 'pin.revoke': {
        const pin = pinsStore.findById(pinId)
        if (!pin) return
        clearPinQueue(pin.id)
        await destroyPinConnections(pin.id)
        pinsStore.revoke(pin.id)
        sendEvent('pin.revoked', { pinId })
        sendEvent('inbox.list', { data: buildInbox() })
        break
      }

      case 'number.renew': {
        const identity = identityStore.load()
        if (!identity) return
        const pins = pinsStore.getActive()
        clearAllPinQueues()
        await destroyAllPinConnections()
        for (const p of pins) pinsStore.revoke(p.id)
        const { generateNumber } = await import('../core/identity.js')
        const newNumber = generateNumber()
        identityStore.save({ ...identity, number: newNumber, renewedAt: Date.now() })
        sendEvent('number.renewed', { data: { number: newNumber } })
        sendEvent('inbox.list', { data: buildInbox() })
        break
      }

      case 'prefs.set':
        // 将来: プリファレンス保存
        break

      case 'file.send': {
        const { dataBase64 } = msg
        const safeFilename = cleanFilename(msg.filename)
        const mimeType = cleanMimeType(msg.mimeType) ?? undefined
        const filePin = pinsStore.findById(pinId)
        if (!filePin || !pinsStore.isActive(filePin)) {
          if (filePin) await expirePin(filePin)
          break
        }
        let fileEntry = connections.get(pinId)
        if (fileEntry && fileEntry.pinValueHash !== filePin.valueHash) {
          await destroyPinConnections(pinId)
          fileEntry = null
        }
        if (!fileEntry?.conn || !trusted(fileEntry)) break
        // What receivers would drop (receive-limits.js) is not sent.
        if (typeof dataBase64 !== 'string' || !dataBase64 || !BASE64_RE.test(dataBase64)) break
        if (msg.mimeType != null && mimeType === undefined) break
        const fileFrame = createFileMessage(safeFilename, mimeType, dataBase64)
        if (fileFrame.byteLength > RECEIVE_LIMITS.maxFrameBytes) break
        fileEntry.conn.write(fileFrame)
        const fileIdentity = identityStore.load()
        messagesStore.append(filePin.value, {
          from: fileIdentity.number, type: 'file', filename: safeFilename, mimeType, isMine: true
        })
        sendEvent('file.sent', { pinId, data: { type: 'file', filename: safeFilename, mimeType, isMine: true, timestamp: Date.now() } })
        break
      }

      case 'chat.start': {
        // As typed (the web UI, an agent): full-width, spaces and upper case are taken as the apps do.
        const safeNumber = validateNumber(normalizeNumber(msg.theirNumber))
        const safePin = validatePin(normalizePin(msg.theirPin))
        if (!safeNumber || !safePin) return
        let contact = contactsStore.create({ theirNumber: safeNumber, theirPin: safePin, label: validateLabel(msg.label) ?? '' })
        // Whether the link they gave carries the public relays mark (uri.js); kept from the latest link.
        if (typeof msg.theirRelays === 'boolean' && contact.theirRelays !== msg.theirRelays) {
          contact = contactsStore.updateRelays(contact.id, msg.theirRelays) ?? contact
        }
        reply('chat.started', { contactId: contact.id, data: contact })
        sendEvent('contacts.list', { data: buildContacts() })
        // With what still waits in the outbox, shown as queued until it is delivered.
        reply('contact.messages.list', { contactId: contact.id, data: withQueued(messagesStore.listContact(contact.id), queuedForContact(contact)) })
        if (!contactConnections.has(contact.id)) await openContactConnection(contact)
        // Messages already waiting for them (from an earlier run): their phone may be woken for them,
        // unless it was woken for what waits within the last hour (by this or another 0x0 process).
        const waitingSince = queueStore.loadAll()
          .filter(i => i.type === 'contact' && i.theirNumber === contact.theirNumber && i.pin === contact.theirPin)
          .reduce((latest, i) => Math.max(latest, i.timestamp || 0), 0)
        const woken = pushWoken.lastWoken(contactSeenKey(contact.id))
        if (waitingSince && !(woken !== null && woken >= waitingSince && Date.now() - woken < REWAKE_MS)) {
          pushNotifier.queued(contactSeenKey(contact.id))
        }
        return contact
      }

      case 'contact.message.send': {
        const { contactId } = msg
        const safeCContent = validateContent(msg.content)
        if (!safeCContent) return
        const contact = contactsStore.findById(contactId)
        if (!contact) return
        const cEntry = contactConnections.get(contactId)
        if (cEntry?.conn && !trusted(cEntry)) return { status: 'untrusted', peer: cEntry.peer }
        // Always through the outbox; 'contact.message.sent' follows on delivery (ADR 0010).
        const localId = isFrameId(msg.localId) ? msg.localId : randomUUID()
        const cQueued = queueStore.append({ type: 'contact', theirNumber: contact.theirNumber, pin: contact.theirPin, content: safeCContent, localId })
        sendEvent('message.queued', { contactId, localId, data: { content: safeCContent, isMine: true, timestamp: cQueued.timestamp, status: 'queued' } })
        pushNotifier.queued(contactSeenKey(contactId))
        if (cEntry?.conn) cEntry.sender.flush(cEntry.conn)
        return { status: deliveryStatus(localId), localId }
      }

      case 'contacts.list':
        sendEvent('contacts.list', { data: buildContacts() })
        break

      case 'pin.label': {
        const { label: pinLabel } = msg
        const targetPin = pinsStore.findById(pinId)
        const newPinLabel = validateLabel(pinLabel)
        if (!targetPin || newPinLabel === null) return
        pinsStore.update(pinId, { label: newPinLabel })
        sendEvent('inbox.list', { data: buildInbox() })
        break
      }

      case 'contact.label': {
        const { contactId, label: newLabel } = msg
        const contactLabel = validateLabel(newLabel)
        if (contactLabel === null) return
        contactsStore.updateLabel(contactId, contactLabel)
        sendEvent('contacts.list', { data: buildContacts() })
        break
      }

      case 'contact.remove': {
        const { contactId: removeId } = msg
        await closeContactConnection(removeId)
        const removed = contactsStore.findById(removeId)
        contactsStore.remove(removeId)
        if (removed) {
          messagesStore.removeContact(removed.id)
          // What still waits for them goes with them: nothing goes out to someone removed.
          queueStore.removeContact(removed.theirNumber, removed.theirPin)
          // A record of my own address (`chat` makes one) shares its channel with my PIN.
          if (removed.theirNumber !== identityStore.load()?.number) {
            trustStore.forget(channelSecret(removed.theirNumber, removed.theirPin).toString('hex'))
          }
        }
        if (typeof removeId === 'string') {
          seenIds.dropPrefix(contactSeenKey(removeId))
          pushCaps.apply(contactSeenKey(removeId), { cap: null })
          pushWoken.forget(contactSeenKey(removeId))
          peerNames.dropPrefix(contactSeenKey(removeId))
          pushNotifier.forget(contactSeenKey(removeId))
        }
        sendEvent('contact.removed', { contactId: removeId })
        sendEvent('contacts.list', { data: buildContacts() })
        break
      }
    }
  }

  async function openConnection(pin) {
    if (connections.has(pin.id)) return
    const identity = identityStore.load()
    if (!identity || !pinsStore.isCurrentActive(pin)) return

    const topic = channelSecret(identity.number, pin.value)
    const entry = { swarm: null, conn: null, pinValueHash: pin.valueHash, channelId: topic.toString('hex'), sender: pinSender(pin) }
    connections.set(pin.id, entry)
    schedulePinExpiry(pin)

    const target = { pinId: pin.id }
    sendStatus(target, entry.channelId, 'connecting')

    const onConnection = (conn, peerInfo) => {
      conn.on('error', () => {})
      if (connections.get(pin.id) !== entry || !pinsStore.isCurrentActive(pin)) {
        conn.destroy?.()
        return
      }
      const peer = admit(target, entry, conn, peerInfo)
      if (!peer) return
      entry.conn = conn
      entry.peer = peer
      entry.sender.attach(conn)
      writeName(conn, myName())

      sendStatus(target, entry.channelId, 'connected', peer)
      flushMessageQueue(pin, conn)

      conn.on('data', async (data) => {
        if (connections.get(pin.id) !== entry || !trusted(entry)) return
        if (!pinsStore.isCurrentActive(pin)) {
          await expirePin(pin)
          return
        }
        const msg = parseMessage(data)
        if (!msg) return

        if (msg.type === 'hello') {
          entry.sender.onHello(conn, msg)
        } else if (msg.type === 'ack') {
          entry.sender.onAck(conn, msg)
        } else if (msg.type === 'push-cap') {
          storePushCap(pinSeenKey(pin), msg)
        } else if (msg.type === 'name') {
          storeName(pinSeenKey(pin), peer.key, msg, target)
        } else if (msg.type === 'message' && typeof msg.content === 'string') {
          const result = receiveFrame({
            msg, conn, seen: seenIds, channel: pinSeenKey(pin),
            store: () => keep('message.received', {
              pinId: pin.id,
              peer,
              claimedName: claimedName(pinSeenKey(pin), peer.key),
              data: { content: msg.content, isMine: false, timestamp: Date.now() }
            }, () => messagesStore.append(pin.value, {
              from: 'peer', content: msg.content, isMine: false
            }))
          })
          if (result === 'stored') await consumeOnce(pin)
        } else if (msg.type === 'file' && typeof msg.data === 'string') {
          const file = receivedFile(msg)
          messagesStore.append(pin.value, { from: 'peer', type: 'file', ...file, isMine: false })
          sendEvent('file.received', {
            pinId: pin.id,
            peer,
            claimedName: claimedName(pinSeenKey(pin), peer.key),
            data: { type: 'file', ...file, isMine: false, timestamp: Date.now() }
          })
          await consumeOnce(pin)
        }
      })

      conn.on('close', () => {
        if (connections.get(pin.id) !== entry) return
        entry.sender.detach(conn)
        if (entry.conn !== conn) {
          // A duplicate closed: what was in flight on it goes out on the live connection.
          if (entry.conn && trusted(entry)) flushMessageQueue(pin, entry.conn)
          return
        }
        entry.conn = null
        sendStatus(target, entry.channelId, 'disconnected')
      })
    }
    entry.swarm = openChannel(topic, pinProof(identity.number, pin.value), onConnection)
    entry.discovery = keepAnnounced(entry.swarm, entry.swarm.join(topic, { server: true, client: true }))
  }

  async function openLobbyConnection(pin) {
    if (lobbyConnections.has(pin.id)) return
    const identity = identityStore.load()
    if (!identity || !pinsStore.isCurrentActive(pin)) return

    const topic = channelSecret(identity.number, pin.value)
    const conns = new Map()
    const entry = { swarm: null, conns, peers: new Map(), senders: new Map(), pinValueHash: pin.valueHash, channelId: topic.toString('hex') }
    lobbyConnections.set(pin.id, entry)
    schedulePinExpiry(pin)

    const onConnection = (conn) => {
      if (lobbyConnections.get(pin.id) !== entry || !pinsStore.isCurrentActive(pin)) {
        conn.destroy?.()
        return
      }
      conn.on('error', () => {})
      const pubKeyHex = conn.remotePublicKey?.toString('hex') ?? null
      // Each requester on a public PIN is its own channel and starts unknown. No proof of the PIN
      // is asked of them, but a false one is closed (swarm.js already does). A newcomer past the
      // number of people a public PIN keeps is turned away before anything is kept about them.
      const peer = pubKeyHex && conn.proof !== 'bad' && roomForRequester(entry.channelId, pubKeyHex) &&
        connectionPeer(`${entry.channelId}:${pubKeyHex}`, conn, CONSENT.unknown)
      if (!peer) {
        conn.destroy?.()
        return
      }
      conns.set(pubKeyHex, conn)
      entry.peers.set(pubKeyHex, peer)
      // Requesters' messages are ACKed, and replies wait for theirs (ADR 0010).
      const sender = lobbySender(pin, pubKeyHex)
      entry.senders.get(pubKeyHex)?.close()
      entry.senders.set(pubKeyHex, sender)
      conn.sendProof?.()
      sender.attach(conn)
      writeName(conn, myName())
      sender.flush(conn) // only replies the owner wrote wait here, so they are approved

      sendEvent('lobby.connected', { pinId: pin.id, pubKeyHex })
      const keepFrom = () => peer.consent === CONSENT.allowed || mayKeepFrom({ pin, channelId: entry.channelId, key: pubKeyHex })

      conn.on('data', async (data) => {
        if (lobbyConnections.get(pin.id) !== entry) return
        if (!pinsStore.isCurrentActive(pin)) {
          await expirePin(pin)
          return
        }
        if (peer.consent === CONSENT.denied) return
        const msg = parseMessage(data)
        if (!msg) return

        if (msg.type === 'hello') {
          sender.onHello(conn, msg)
        } else if (msg.type === 'ack') {
          sender.onAck(conn, msg)
        } else if (msg.type === 'name') {
          storeName(lobbySeenKey(pin, pubKeyHex.slice(0, 16)), pubKeyHex, msg, { pinId: pin.id, pubKeyHex })
        } else if (msg.type === 'message' && typeof msg.content === 'string') {
          const shortKey = pubKeyHex.slice(0, 16)
          const result = receiveFrame({
            msg, conn, seen: seenIds, channel: lobbySeenKey(pin, shortKey),
            store: () => {
              // Only so much from someone I have not answered; what is not kept is not ACKed.
              if (!keepFrom()) return false
              return keep('lobby.message', {
                pinId: pin.id, pubKeyHex, shortKey, peer,
                claimedName: claimedName(lobbySeenKey(pin, shortKey), pubKeyHex),
                data: { content: msg.content, isMine: false, timestamp: Date.now() }
              }, () => messagesStore.append(pin.value, {
                from: 'peer', content: msg.content, isMine: false, pubKeyHex: shortKey
              }))
            }
          })
          if (result === 'stored') await consumeOnce(pin)
        } else if (msg.type === 'file' && typeof msg.data === 'string') {
          if (!keepFrom()) return
          const shortKey = pubKeyHex.slice(0, 16)
          const file = receivedFile(msg)
          messagesStore.append(pin.value, { from: 'peer', type: 'file', ...file, isMine: false, pubKeyHex: shortKey })
          sendEvent('lobby.file', {
            pinId: pin.id, pubKeyHex, shortKey, peer,
            claimedName: claimedName(lobbySeenKey(pin, shortKey), pubKeyHex),
            data: { type: 'file', ...file, isMine: false, timestamp: Date.now() }
          })
          await consumeOnce(pin)
        }
      })

      conn.on('close', () => {
        sender.detach(conn)
        if (lobbyConnections.get(pin.id) !== entry || conns.get(pubKeyHex) !== conn) return
        conns.delete(pubKeyHex)
        entry.peers.delete(pubKeyHex)
        entry.senders.delete(pubKeyHex)
        sendEvent('lobby.disconnected', { pinId: pin.id, pubKeyHex })
      })
    }
    entry.swarm = openChannel(topic, pinProof(identity.number, pin.value), onConnection)
    entry.discovery = keepAnnounced(entry.swarm, entry.swarm.join(topic, { server: true, client: true }))
  }

  // Write what waits for this PIN on `conn` (the sender keeps it until the peer ACKs).
  function flushMessageQueue(pin, conn) {
    const pending = messageQueue.get(pin.id)
    if (!pending || pending.length === 0) return
    if (!pinsStore.isCurrentActive(pin)) {
      clearPinQueue(pin.id, pin.valueHash)
      return
    }
    const stale = pending.filter(queued => queued.pinValueHash !== pin.valueHash)
    for (const queued of stale) queueStore.remove(queued.id)
    if (stale.length) messageQueue.set(pin.id, pending.filter(queued => queued.pinValueHash === pin.valueHash))
    connections.get(pin.id)?.sender.flush(conn)
  }

  function recordOutcome(localId, acked) {
    outcomes.set(localId, acked ? 'delivered' : 'sent')
    if (outcomes.size > 1000) outcomes.delete(outcomes.keys().next().value)
  }

  // Outgoing legacy messages wait in the outbox until the peer ACKs them, or until written
  // when the peer never says hello (an older client). ADR 0010.
  function pinSender(pin) {
    return createAckSender({
      pending: () => (messageQueue.get(pin.id) || []).filter(item => item.pinValueHash === pin.valueHash),
      encode: item => createMessage(item.content, item.id),
      delivered: (item, { acked }) => {
        const rest = (messageQueue.get(pin.id) || []).filter(i => i.id !== item.id)
        if (rest.length) messageQueue.set(pin.id, rest)
        else messageQueue.delete(pin.id)
        queueStore.remove(item.id)
        const me = identityStore.load()
        if (me) messagesStore.append(pin.value, { from: me.number, content: item.content, isMine: true, timestamp: item.timestamp, localId: item.id })
        recordOutcome(item.id, acked)
        sendEvent('message.delivered', { pinId: pin.id, localId: item.id, acked })
      },
      setTimer: unrefTimer
    })
  }

  // A requester's outbox on a public PIN (lobby-replies.js); 'message.sent' once delivered.
  function lobbySender(pin, pubKeyHex) {
    return replySender(pin, pubKeyHex, {
      setTimer: unrefTimer,
      onDelivered: (item, { acked }) => {
        recordOutcome(item.id, acked)
        sendEvent('message.sent', {
          pinId: pin.id, localId: item.id, pubKeyHex, shortKey: pubKeyHex.slice(0, 16), acked,
          data: { content: item.content, isMine: true, timestamp: item.timestamp, status: 'delivered' }
        })
      }
    })
  }

  function contactSender(contact) {
    const matches = i => i.type === 'contact' && i.theirNumber === contact.theirNumber && i.pin === contact.theirPin
    return createAckSender({
      pending: () => queueStore.loadAll().filter(matches),
      encode: item => createMessage(item.content, item.id),
      delivered: (item, { acked }) => {
        // Kept once: another process of this home (listen, send) may have delivered it too.
        const mine = queueStore.remove(item.id)
        const me = identityStore.load()
        if (me && mine) messagesStore.appendContact(contact.id, { from: me.number, content: item.content, isMine: true, timestamp: item.timestamp, localId: item.id })
        recordOutcome(item.id, acked)
        sendEvent('contact.message.sent', {
          contactId: contact.id,
          localId: item.id,
          acked,
          data: { content: item.content, isMine: true, timestamp: item.timestamp, status: 'delivered' }
        })
      },
      setTimer: unrefTimer
    })
  }

  // How an own message left the outbox, or undefined while it is still in it.
  function deliveryOutcome(localId) {
    return outcomes.get(localId)
  }

  // 'delivered' (ACKed), 'sent' (written, no ACK yet, or a peer without ACK support) or 'queued'.
  function deliveryStatus(localId) {
    if (outcomes.has(localId)) return outcomes.get(localId)
    for (const entry of [...connections.values(), ...contactConnections.values()]) {
      if (entry.sender?.status(localId) === 'sent') return 'sent'
    }
    for (const entry of lobbyConnections.values()) {
      for (const sender of entry.senders.values()) if (sender.status(localId) === 'sent') return 'sent'
    }
    return 'queued'
  }

  // The trust channel of a public PIN; each requester's is this plus `:<their key>`.
  function lobbyChannelId(pin) {
    const number = identityStore.load()?.number
    return number ? channelSecret(number, pin.value).toString('hex') : null
  }

  // The consent kept for a requester on a public PIN, or undefined.
  function requesterConsent(pin, key) {
    const channelId = lobbyChannelId(pin)
    return channelId ? trustStore.requesters(channelId).find(r => r.key === key)?.consent : undefined
  }

  // A requester's full key from a full one or from its thread's name (the first 16 characters):
  // from those kept in trust.json, connected now, stored with a message or waiting for a reply.
  // null unless exactly one key matches.
  function requesterKey(pin, ref) {
    if (typeof ref !== 'string' || !/^[0-9a-f]{16}([0-9a-f]{48})?$/.test(ref)) return null
    if (KEY_RE.test(ref)) return ref
    const channelId = lobbyChannelId(pin)
    const keys = new Set([
      ...(channelId ? trustStore.requesters(channelId).map(r => r.key) : []),
      ...(lobbyConnections.get(pin.id)?.conns.keys() ?? []),
      ...messagesStore.list(pin.value, 1000, ref).map(m => m.pubKeyHex),
      ...queuedForPin(pin).map(i => i.peer)
    ])
    const found = [...keys].filter(k => typeof k === 'string' && KEY_RE.test(k) && k.startsWith(ref))
    return found.length === 1 ? found[0] : null
  }

  // A public PIN's threads, each with the requester's full key where it is known (pubKeyHex, else
  // the thread's name) and its name (shortKey). Denied requesters are left out.
  function lobbyThreads(pin) {
    return messagesStore.listLobbyThreads(pin.value).flatMap((thread) => {
      const shortKey = thread.pubKeyHex
      const key = requesterKey(pin, shortKey)
      if (key && requesterConsent(pin, key) === CONSENT.denied) return []
      return [{ ...thread, pubKeyHex: key ?? shortKey, shortKey }]
    })
  }

  function queuedForContact(contact) {
    return queueStore.loadAll().filter(i => i.type === 'contact' && i.theirNumber === contact.theirNumber && i.pin === contact.theirPin)
  }

  function queuedForPin(pin) {
    return queueStore.loadAll().filter(i => i.type === 'pin' && i.pinId === pin.id && i.pinValueHash === pin.valueHash)
  }

  // Stored history plus own messages still waiting in the outbox (status 'queued'), by time.
  function withQueued(stored, queued) {
    const me = identityStore.load()
    return stored.concat(queued.map(item => ({
      from: me?.number ?? '', content: item.content, isMine: true,
      timestamp: item.timestamp, localId: item.id, status: 'queued'
    }))).sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0))
  }

  function buildInbox() {
    const pins = pinsStore.getActive()
    return pins.map(pin => {
      const msgs = messagesStore.list(pin.value)
      const latest = msgs[msgs.length - 1] || null
      const unread = msgs.filter(m => !m.isMine).length
      return { ...pin, messageCount: msgs.length, unread, latest }
    })
  }

  function buildContacts() {
    return contactsStore.loadAll().map(c => {
      const msgs = messagesStore.listContact(c.id)
      const latest = msgs[msgs.length - 1] || null
      const unread = msgs.filter(m => !m.isMine).length
      return { ...c, messageCount: msgs.length, unread, latest }
    })
  }

  // Their address is only looked on, never announced: on a public PIN many people share it, and a
  // device announced there would be found by newcomers and taken for its owner. `waiting`: this
  // process stays for them (listenAll), so it keeps looking at least every WAITING_LOOKUP_MAX_MS.
  async function openContactConnection(contact, { waiting = false } = {}) {
    const topic = channelSecret(contact.theirNumber, contact.theirPin)
    const swarm = createSwarm(topic, pinProof(contact.theirNumber, contact.theirPin))
    const entry = { swarm, conn: null, channelId: topic.toString('hex'), sender: contactSender(contact), lookups: 0, lookupTimer: null, waiting }
    contactConnections.set(contact.id, entry)
    const target = { contactId: contact.id }

    sendStatus(target, entry.channelId, 'connecting')

    entry.discovery = swarm.join(topic, { server: false, client: true })

    swarm.on('connection', (conn, peerInfo) => {
      conn.on('error', () => {})
      if (contactConnections.get(contact.id) !== entry) {
        conn.destroy?.()
        return
      }
      const peer = admit(target, entry, conn, peerInfo)
      if (!peer) {
        scheduleLookup(contact.id, entry)
        return
      }
      entry.conn = conn
      entry.peer = peer
      entry.sender.attach(conn)
      writeName(conn, myName())

      sendStatus(target, entry.channelId, 'connected', peer)
      entry.sender.flush(conn)

      conn.on('data', (data) => {
        if (contactConnections.get(contact.id) !== entry || !trusted(entry)) return
        entry.lookups = 0 // it talks to us, so it has not turned us away
        const msg = parseMessage(data)
        if (!msg) return
        if (msg.type === 'hello') return entry.sender.onHello(conn, msg)
        if (msg.type === 'ack') return entry.sender.onAck(conn, msg)
        if (msg.type === 'push-cap') return storePushCap(contactSeenKey(contact.id), msg)
        if (msg.type === 'name') return storeName(contactSeenKey(contact.id), peer.key, msg, target)
        if (msg.type !== 'message' || typeof msg.content !== 'string') return

        receiveFrame({
          msg, conn, seen: seenIds, channel: contactSeenKey(contact.id),
          store: () => keep('contact.message.received', {
            contactId: contact.id,
            peer,
            claimedName: claimedName(contactSeenKey(contact.id), peer.key),
            // The message's own id: `listen --exec` hands it on (exec-pending.js).
            data: { content: msg.content, isMine: false, timestamp: Date.now(), ...(isFrameId(msg.id) ? { messageId: msg.id } : {}) }
          }, () => messagesStore.appendContact(contact.id, {
            from: contact.theirNumber, content: msg.content, isMine: false
          }))
        })
      })

      conn.on('close', () => {
        entry.sender.detach(conn)
        // A closing duplicate must not mark the live connection as gone; what was in
        // flight on it goes out on the live one.
        if (entry.conn !== conn) {
          if (entry.conn && contactConnections.get(contact.id) === entry && trusted(entry)) entry.sender.flush(entry.conn)
          return
        }
        entry.conn = null
        if (contactConnections.get(contact.id) !== entry) return
        sendStatus(target, entry.channelId, 'disconnected')
        scheduleLookup(contact.id, entry)
      })
    })

    // Hyperswarm looks once and then again after 10 minutes. The first look can come too early
    // (the address is still being announced) or fail, so keep looking from the start.
    scheduleLookup(contact.id, entry)
  }

  // Keep looking for the known device, ever less often. A connection they close
  // without a word (we are the device they turned away) does not start the waits over.
  function scheduleLookup(contactId, entry) {
    if (entry.lookupTimer || entry.conn) return
    const step = LOOKUP_MS[Math.min(entry.lookups, LOOKUP_MS.length - 1)]
    const wait = entry.waiting ? Math.min(step, WAITING_LOOKUP_MAX_MS) : step
    entry.lookups++
    entry.lookupTimer = unrefTimer(() => {
      entry.lookupTimer = null
      if (contactConnections.get(contactId) !== entry || entry.conn) return
      Promise.resolve(entry.discovery?.refresh({ client: true, server: false })).catch(() => {})
      scheduleLookup(contactId, entry)
    }, wait)
  }

  async function closeContactConnection(contactId) {
    const entry = contactConnections.get(contactId)
    if (!entry) return
    contactConnections.delete(contactId)
    clearTimeout(entry.lookupTimer)
    entry.sender.close()
    await entry.swarm.destroy().catch(() => {})
  }

  // A requester on a public PIN: its key and consent, or null when it is denied
  // (or when the trust store cannot be read, so nothing is trusted by accident).
  function connectionPeer(channelId, conn, firstConsent) {
    const key = conn.remotePublicKey?.toString('hex')
    if (!key) return null
    try {
      const peer = { key, ...trustStore.check(channelId, key, firstConsent) }
      return peer.consent === CONSENT.denied ? null : peer
    } catch {
      return null
    }
  }

  function trusted(entry) {
    return entry.peer?.consent === CONSENT.allowed
  }

  // Decide about a device on a channel: the one connected now, or on a direct PIN or contact the
  // one that was turned away and waits. `expectedKey` is its full key as the caller was shown it,
  // so a device that came later is never trusted by mistake. Returns the peer, or null when the
  // key is neither of them (nothing changes then).
  // The peer object is shared with the connection's handlers, so it is updated in place.
  function setConsent({ pinId, contactId, pubKeyHex, expectedKey, consent }) {
    if (!expectedKey) return null
    const lobby = pinId && pinsStore.findById(pinId)?.type === 'lobby'
    if (lobby) {
      const entry = lobbyConnections.get(pinId)
      if (!entry || !pubKeyHex || pubKeyHex !== expectedKey) return null
      const peer = entry.peers.get(pubKeyHex) ?? { key: pubKeyHex }
      trustStore.set(`${entry.channelId}:${pubKeyHex}`, pubKeyHex, consent)
      Object.assign(peer, { consent, keyChanged: false })
      if (consent === CONSENT.denied) {
        // What was written to them and waits in the outbox (lobby-replies.js) never goes out.
        for (const item of queueStore.loadAll().filter(i => i.type === 'pin' && i.pinId === pinId && i.peer === pubKeyHex)) queueStore.remove(item.id)
        entry.conns.get(pubKeyHex)?.destroy?.()
      }
      return peer
    }

    const target = contactId ? { contactId } : { pinId }
    const channelId = directChannelId(target)
    if (!channelId) return null
    const entry = directEntry(target)
    if (trustStore.decide(channelId, expectedKey, consent)) {
      if (consent === CONSENT.allowed) void reopen(target)
      else sendStatus(target, channelId, entry?.conn ? 'connected' : 'disconnected', entry?.conn ? entry.peer : null)
      return { key: expectedKey, consent, keyChanged: false }
    }
    if (entry?.peer?.key !== expectedKey || !trustStore.setPinned(channelId, expectedKey, consent)) return null
    Object.assign(entry.peer, { consent, keyChanged: false })
    if (consent === CONSENT.denied) entry.conn?.destroy?.()
    else if (entry.conn) sendStatus(target, channelId, 'connected', entry.peer)
    return entry.peer
  }

  // Start a channel over for the device that was just allowed, so it gets in at once: the old
  // connection, and what the old device gave us to wake it, are gone.
  async function reopen({ pinId, contactId }) {
    try {
      if (contactId) {
        pushCaps.apply(contactSeenKey(contactId), { cap: null })
        pushWoken.forget(contactSeenKey(contactId))
        await closeContactConnection(contactId)
        const contact = contactsStore.findById(contactId)
        if (contact && !contactConnections.has(contactId)) await openContactConnection(contact)
      } else {
        const pin = pinsStore.findById(pinId)
        pushCaps.apply(pinSeenKey(pin), { cap: null })
        await destroyPinConnections(pinId)
        if (pinsStore.isCurrentActive(pin)) await openConnection(pin)
      }
    } catch {}
  }

  // The trust channel of one of my active direct PINs or of a contact, connected or not.
  function directChannelId({ pinId, contactId }) {
    if (contactId) {
      const contact = contactsStore.findById(contactId)
      return contact ? channelSecret(contact.theirNumber, contact.theirPin).toString('hex') : null
    }
    const pin = pinsStore.findById(pinId)
    const number = identityStore.load()?.number
    return pin && number && pin.type !== 'lobby' && pinsStore.isActive(pin) ? channelSecret(number, pin.value).toString('hex') : null
  }

  // The device that was turned away on a direct PIN or contact and waits for a decision:
  // { key, at, knownConnected } or null.
  function waitingDevice(target) {
    const channelId = directChannelId(target)
    const other = channelId && trustStore.waiting(channelId)
    return other ? { ...other, knownConnected: !!directEntry(target)?.conn } : null
  }

  function directEntry({ pinId, contactId }) {
    return contactId ? contactConnections.get(contactId) : connections.get(pinId)
  }

  // The trusted state of whoever is connected on a direct PIN or contact right now.
  function connectedPeer({ pinId, contactId }) {
    const entry = directEntry({ pinId, contactId })
    return entry?.conn ? entry.peer : null
  }

  // The name a peer gave itself (unchecked, '' if none): the device on a direct PIN or contact
  // (`key`, else the connected one), or a requester on a public PIN (`pinId` and `pubKeyHex`).
  function peerName({ pinId, contactId, pubKeyHex, key }) {
    if (contactId) return claimedName(contactSeenKey(contactId), key ?? directEntry({ contactId })?.peer?.key)
    const pin = pinId && pinsStore.findById(pinId)
    if (!pin) return ''
    if (pubKeyHex) return claimedName(lobbySeenKey(pin, pubKeyHex.slice(0, 16)), pubKeyHex)
    return claimedName(pinSeenKey(pin), key ?? directEntry({ pinId })?.peer?.key)
  }

  // Receive on every active PIN, and from the contacts talked to lately: someone we reached on
  // their address can only answer while we are there too (the web UI on connect, the MCP server
  // on start, `c0x0 listen`).
  function listenAll() {
    return Promise.all([
      ...pinsStore.getActive().map(pin => listen(pin).catch(() => {})),
      listenContacts()
    ])
  }

  // Wait for every contact talked to or added within RECENT_CONTACT_MS; returns those contacts.
  // Not my own addresses (my PINs are listened on), nor a device whose address is unknown.
  async function listenContacts(now = Date.now()) {
    const me = identityStore.load()
    const recent = contactsStore.loadAll().filter((c) => {
      if (!validateNumber(c.theirNumber) || !validatePin(c.theirPin) || c.theirNumber === me?.number) return false
      const msgs = messagesStore.listContact(c.id)
      const last = Math.max(c.createdAt || 0, msgs[msgs.length - 1]?.timestamp || 0)
      return now - last <= RECENT_CONTACT_MS
    })
    // A contact removed meanwhile (by another process) is not waited for any more.
    for (const [id, entry] of [...contactConnections]) {
      if (entry.waiting && !recent.some(c => c.id === id)) await closeContactConnection(id)
    }
    for (const contact of recent) {
      const entry = contactConnections.get(contact.id)
      if (entry?.waiting) continue
      if (entry) await closeContactConnection(contact.id)
      await openContactConnection(contact, { waiting: true }).catch(() => {})
    }
    return recent
  }

  // Join a PIN's topic (once per PIN value) so peers can reach it.
  async function listen(pin) {
    const entry = (pin.type === 'lobby' ? lobbyConnections : connections).get(pin.id)
    if (entry?.pinValueHash === pin.valueHash) return
    if (entry) await destroyPinConnections(pin.id)
    if (pin.type === 'lobby') await openLobbyConnection(pin)
    else await openConnection(pin)
  }

  // Resolves true once the PIN is announced on the DHT, false on timeout.
  async function announced(pinId, timeoutMs) {
    const discovery = (connections.get(pinId) || lobbyConnections.get(pinId))?.discovery
    if (!discovery) return false
    let timer
    const timeout = new Promise(resolve => { timer = setTimeout(resolve, timeoutMs, false) })
    try {
      return await Promise.race([discovery.flushed().then(() => true, () => false), timeout])
    } finally {
      clearTimeout(timer)
    }
  }

  function isConnected({ pinId, contactId }) {
    if (contactId) return !!contactConnections.get(contactId)?.conn
    return !!connections.get(pinId)?.conn || (lobbyConnections.get(pinId)?.conns.size ?? 0) > 0
  }

  // 'ok', 'checking', 'no_reply' (UDP seems blocked) or 'idle' (nothing joined yet).
  function networkState() {
    const entries = [...connections.values(), ...lobbyConnections.values(), ...contactConnections.values()]
    return combineStates(entries.map(entry => entry.swarm?.network?.state()).filter(Boolean))
  }

  // True when public relays answer and the usual way does not: from here, only someone who has
  // public relays on can be reached.
  function relaysOnly() {
    if (!publicRelays() || networkState() !== 'ok') return false
    const entries = [...connections.values(), ...lobbyConnections.values(), ...contactConnections.values()]
    return combineStates(entries.map(entry => entry.swarm?.usual?.state()).filter(Boolean)) === 'no_reply'
  }

  // The usual way alone (without public relays), as networkState says it: `c0x0 listen` combines
  // it with its own PINs' to tell whether only public relays get through.
  function usualState() {
    const entries = [...connections.values(), ...lobbyConnections.values(), ...contactConnections.values()]
    return combineStates(entries.map(entry => entry.swarm?.usual?.state()).filter(Boolean))
  }

  // How many contacts (of those waited for) are connected right now.
  function connectedContacts() {
    return [...contactConnections.values()].filter(entry => entry.conn).length
  }

  // In-process callers (the MCP server) drive the same engine without a WebSocket.
  return { dispatch, shutdown, initData, listen, listenAll, listenContacts, announced, networkState, relaysOnly, usualState, connectedContacts, isConnected, connectedPeer, peerName, waitingDevice, setConsent, deliveryStatus, deliveryOutcome }
}

