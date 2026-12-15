import path from 'path'
import { randomUUID } from 'crypto'
import { createSwarm, openChannel } from '../core/swarm.js'
import { channelSecret } from '../core/channel.js'
import { createMessage, createFileMessage, createPinMigrate, parseMessage } from '../core/message.js'
import { generatePin } from '../core/pin.js'
import { scheduleAt, parseExpiry } from '../core/expiry.js'
import { NUMBER_RE, PIN_RE } from '../core/uri.js'
import * as trustStore from '../storage/trust.js'

const { CONSENT } = trustStore
import { notifyRecipient, queueNotificationSync } from '../core/notification-client.js'
import * as identityStore from '../storage/identity.js'
import * as pinsStore from '../storage/pins.js'
import * as messagesStore from '../storage/messages.js'
import * as contactsStore from '../storage/contacts.js'
import * as queueStore from '../storage/queue.js'
import * as notificationStore from '../storage/notification.js'


function validateLabel(v) {
  return typeof v === 'string' ? v.slice(0, 100) : ''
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
function validatePlatform(v) {
  if (v === 'fcm' || v === 'android') return 'android'
  if (v === 'apns' || v === 'ios') return 'ios'
  return null
}
function validateFilename(v) {
  if (typeof v !== 'string') return 'file'
  return path.basename(v).slice(0, 255) || 'file'
}

export function createApiHandler(ws) {
  const connections = new Map()        // pinId → { swarm, conn }
  const lobbyConnections = new Map()   // pinId → { swarm, conns: Map<pubKeyHex, conn> }
  const contactConnections = new Map() // contactId → { swarm, conn }
  const messageQueue = new Map()       // pinId → [{ id, content, timestamp }]
  const expiryTimers = new Map()
  const onceConsumed = new Set()

  queueNotificationSync()

  function sendEvent(event, payload = {}) {
    if (ws.readyState !== ws.OPEN) return
    ws.send(JSON.stringify({ event, ...payload }))
  }

  function clearPinQueue(pinId, pinValueHash = null) {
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
  }

  async function destroyPinConnections(pinId) {
    const timer = expiryTimers.get(pinId)
    timer?.cancel()
    expiryTimers.delete(pinId)

    const direct = connections.get(pinId)
    if (direct) {
      connections.delete(pinId)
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
      queueNotificationSync()
      sendEvent('inbox.list', { data: buildInbox() })
      return
    }
    if (pinsStore.isActive(current)) pinsStore.revoke(current.id)
    clearPinQueue(pin.id)
    await destroyPinConnections(pin.id)
    queueNotificationSync()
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
  for (const item of queueStore.loadAll().filter(i => i.type === 'pin' && i.pinId)) {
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
  const identity = identityStore.load()
  if (identity && ws.readyState === ws.OPEN) {
    sendEvent('init', { data: {
      number: identity.number,
      inbox: buildInbox(),
      contacts: buildContacts(),
      prefs: { theme: 'dark' }
    }})
  }

  ws.on('message', async (raw) => {
    let msg
    try { msg = JSON.parse(raw.toString()) } catch { return }
    await dispatch(msg)
  })

  async function shutdown() {
    await destroyAllPinConnections()
    for (const { swarm } of contactConnections.values()) {
      await swarm.destroy().catch(() => {})
    }
    contactConnections.clear()
    for (const timer of expiryTimers.values()) timer.cancel()
    expiryTimers.clear()
  }

  ws.on('close', shutdown)

  async function dispatch(msg) {
    const { cmd, pinId, content, label, expiry, key, value, type: pinType } = msg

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
          sendEvent('lobby.threads', { pinId, data: messagesStore.listLobbyThreads(pin.value) })
        } else {
          sendEvent('messages.list', { pinId, data: messagesStore.list(pin.value) })
        }
        await listen(pin)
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
        const localId = msg.localId || randomUUID()
        const senderIdentity = identityStore.load()

        // 玄関PIN: pubKeyHex 指定で特定接続者に送信
        if (pin.type === 'lobby') {
          const { pubKeyHex } = msg
          if (!pubKeyHex) return
          let lobbyEntry = lobbyConnections.get(pinId)
          if (lobbyEntry && lobbyEntry.pinValueHash !== pin.valueHash) {
            await destroyPinConnections(pinId)
            lobbyEntry = null
          }
          const conn = lobbyEntry?.conns?.get(pubKeyHex)
          if (!conn) return

          // 初回返信 → pin_migrate を自動送信
          const prevMine = messagesStore.list(pin.value, 1000, pubKeyHex.slice(0, 16)).filter(m => m.isMine)
          let newPin = null
          if (prevMine.length === 0) {
            const newPinValue = generatePin(pin.value.length)
            newPin = pinsStore.create({ value: newPinValue, label: '', expiry: 'none', expiresAt: null, type: 'direct' })
            queueNotificationSync()
            conn.write(createPinMigrate(senderIdentity.number, newPinValue))
            sendEvent('lobby.migrated', { pinId, pubKeyHex, newPinId: newPin.id, newPinValue })
            sendEvent('inbox.list', { data: buildInbox() })
          }

          conn.write(createMessage(safeContent))
          // Replying to a requester is what approves them.
          if (lobbyEntry.peers.get(pubKeyHex)?.consent !== CONSENT.allowed) {
            setConsent({ pinId, pubKeyHex, expectedKey: pubKeyHex, consent: CONSENT.allowed })
          }
          messagesStore.append(pin.value, { from: senderIdentity.number, content: safeContent, isMine: true, pubKeyHex: pubKeyHex.slice(0, 16) })
          sendEvent('message.sent', {
            pinId,
            localId,
            pubKeyHex,
            shortKey: pubKeyHex.slice(0, 16),
            data: { content: safeContent, isMine: true, timestamp: Date.now(), status: 'delivered' }
          })
          return { status: 'sent', migratedTo: newPin }
        }

        // 通常PIN
        let entry = connections.get(pinId)
        if (entry && entry.pinValueHash !== pin.valueHash) {
          await destroyPinConnections(pinId)
          entry = null
        }
        if (!entry?.conn) {
          const pending = messageQueue.get(pinId) || []
          pending.push({ id: localId, content: safeContent, timestamp: Date.now(), pinValueHash: pin.valueHash })
          messageQueue.set(pinId, pending)
          queueStore.append({ type: 'pin', pinId, pinValueHash: pin.valueHash, content: safeContent, localId })
          sendEvent('message.queued', { pinId, localId })
          return { status: 'queued' }
        }
        // Never write to a peer this channel does not trust (key changed or not allowed).
        if (!trusted(entry)) return { status: 'untrusted', peer: entry.peer }
        entry.conn.write(createMessage(safeContent))
        messagesStore.append(pin.value, { from: senderIdentity.number, content: safeContent, isMine: true })
        sendEvent('message.sent', { pinId, localId, data: { content: safeContent, isMine: true, timestamp: Date.now(), status: 'delivered' } })
        return { status: 'sent' }
      }

      case 'pin.create': {
        const { expiry: exp = 'none', expiresAt = null } = parseExpiry(expiry)
        const requestedValue = value === undefined || value === null || value === '' ? null : validatePin(value)
        if (value !== undefined && value !== null && value !== '' && !requestedValue) return
        const pinValue = requestedValue || generatePin()
        const pin = pinsStore.create({ value: pinValue, label: validateLabel(label), expiry: exp, expiresAt, type: pinType === 'lobby' ? 'lobby' : 'direct' })
        queueNotificationSync()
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
        pinsStore.rotate(pin.id, generatePin(pin.value.length))
        queueNotificationSync()
        schedulePinExpiry(pinsStore.findById(pinId))
        const rotated = pinsStore.findById(pinId)
        sendEvent('pin.rotated', { pinId, data: rotated })
        sendEvent('inbox.list', { data: buildInbox() })
        await listen(rotated)
        break
      }

      // Allow or deny whoever is connected now; `expectedKey` is the key the user was shown.
      case 'peer.consent': {
        const { contactId, expectedKey, consent } = msg
        if (consent !== CONSENT.allowed && consent !== CONSENT.denied) return
        return setConsent({ pinId: contactId ? undefined : pinId, contactId, expectedKey, consent })
      }

      case 'pin.revoke': {
        const pin = pinsStore.findById(pinId)
        if (!pin) return
        clearPinQueue(pin.id)
        await destroyPinConnections(pin.id)
        pinsStore.revoke(pin.id)
        queueNotificationSync()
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
        queueNotificationSync()
        sendEvent('number.renewed', { data: { number: newNumber } })
        sendEvent('inbox.list', { data: buildInbox() })
        break
      }

      case 'prefs.set':
        // 将来: プリファレンス保存
        break

      case 'notify.register': {
        const { token, platform } = msg
        const safePlatform = validatePlatform(platform)
        if (!token || typeof token !== 'string' || token.length > 512 || !safePlatform) break
        const notifyIdentity = identityStore.load()
        if (!notifyIdentity) break
        notificationStore.setPushToken(token, safePlatform)
        await queueNotificationSync()
        sendEvent('notify.registered', {})
        break
      }

      case 'notify.unregister': {
        notificationStore.disable()
        await queueNotificationSync()
        sendEvent('notify.unregistered', {})
        break
      }

      case 'file.send': {
        const { mimeType, dataBase64 } = msg
        const safeFilename = validateFilename(msg.filename)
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
        fileEntry.conn.write(createFileMessage(safeFilename, mimeType, dataBase64))
        const fileIdentity = identityStore.load()
        messagesStore.append(filePin.value, {
          from: fileIdentity.number, type: 'file', filename: safeFilename, mimeType, isMine: true
        })
        sendEvent('file.sent', { pinId, data: { filename: safeFilename, mimeType, isMine: true, timestamp: Date.now() } })
        break
      }

      case 'chat.start': {
        const safeNumber = validateNumber(msg.theirNumber)
        const safePin = validatePin(msg.theirPin)
        if (!safeNumber || !safePin) return
        const contact = contactsStore.create({ theirNumber: safeNumber, theirPin: safePin, label: validateLabel(msg.label) })
        sendEvent('chat.started', { contactId: contact.id, data: contact })
        sendEvent('contacts.list', { data: buildContacts() })
        const cMsgs = messagesStore.list(contact.theirPin)
        sendEvent('contact.messages.list', { contactId: contact.id, data: cMsgs })
        if (!contactConnections.has(contact.id)) await openContactConnection(contact)
        return contact
      }

      case 'contact.message.send': {
        const { contactId } = msg
        const safeCContent = validateContent(msg.content)
        if (!safeCContent) return
        const contact = contactsStore.findById(contactId)
        if (!contact) return
        const cEntry = contactConnections.get(contactId)
        if (!cEntry?.conn) {
          queueStore.append({ type: 'contact', theirNumber: contact.theirNumber, pin: contact.theirPin, content: safeCContent })
          sendEvent('message.queued', { contactId })
          return { status: 'queued' }
        }
        if (!trusted(cEntry)) return { status: 'untrusted', peer: cEntry.peer }
        cEntry.conn.write(createMessage(safeCContent))
        const me = identityStore.load()
        messagesStore.append(contact.theirPin, { from: me.number, content: safeCContent, isMine: true })
        sendEvent('contact.message.sent', { contactId, data: { content: safeCContent, isMine: true, timestamp: Date.now() } })
        // 相手に通知を送る（バックグラウンド、失敗は無視）
        notifyRecipient(contact.theirNumber, contact.theirPin)
        return { status: 'sent' }
      }

      case 'contacts.list':
        sendEvent('contacts.list', { data: buildContacts() })
        break

      case 'pin.label': {
        const { label: pinLabel } = msg
        const targetPin = pinsStore.findById(pinId)
        if (!targetPin) return
        pinsStore.update(pinId, { label: validateLabel(pinLabel) })
        sendEvent('inbox.list', { data: buildInbox() })
        break
      }

      case 'contact.label': {
        const { contactId, label: newLabel } = msg
        contactsStore.updateLabel(contactId, newLabel || '')
        sendEvent('contacts.list', { data: buildContacts() })
        break
      }

      case 'contact.remove': {
        const { contactId: removeId } = msg
        if (contactConnections.has(removeId)) {
          const { swarm } = contactConnections.get(removeId)
          await swarm.destroy().catch(() => {})
          contactConnections.delete(removeId)
        }
        contactsStore.remove(removeId)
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
    const entry = { swarm: null, conn: null, pinValueHash: pin.valueHash, channelId: topic.toString('hex') }
    connections.set(pin.id, entry)
    schedulePinExpiry(pin)

    sendEvent('peer.status', { pinId: pin.id, status: 'connecting' })

    const onConnection = (conn) => {
      conn.on('error', () => {})
      const peer = connectionPeer(entry.channelId, conn, CONSENT.allowed)
      if (connections.get(pin.id) !== entry || !pinsStore.isCurrentActive(pin) || !peer) {
        conn.destroy?.()
        return
      }
      entry.conn = conn
      entry.peer = peer

      sendEvent('peer.status', { pinId: pin.id, status: 'connected', peer })
      // Queued messages only go to the peer this channel trusts.
      if (peer.consent === CONSENT.allowed) flushMessageQueue(pin, conn)

      conn.on('data', async (data) => {
        if (connections.get(pin.id) !== entry) return
        if (!pinsStore.isCurrentActive(pin)) {
          await expirePin(pin)
          return
        }
        const msg = parseMessage(data)
        if (!msg) return

        if (msg.type === 'message' && typeof msg.content === 'string') {
          messagesStore.append(pin.value, {
            from: 'peer', content: msg.content, isMine: false
          })
          sendEvent('message.received', {
            pinId: pin.id,
            peer,
            data: { content: msg.content, isMine: false, timestamp: Date.now() }
          })
          await consumeOnce(pin)
        } else if (msg.type === 'file' && typeof msg.data === 'string') {
          messagesStore.append(pin.value, {
            from: 'peer', type: 'file', filename: msg.filename, mimeType: msg.mimeType, isMine: false
          })
          sendEvent('file.received', {
            pinId: pin.id,
            peer,
            data: {
              filename: msg.filename,
              mimeType: msg.mimeType,
              dataBase64: msg.data,
              isMine: false,
              timestamp: Date.now()
            }
          })
          await consumeOnce(pin)
        }
      })

      conn.on('close', () => {
        if (connections.get(pin.id) !== entry || entry.conn !== conn) return
        entry.conn = null
        sendEvent('peer.status', { pinId: pin.id, status: 'disconnected' })
      })
    }
    entry.swarm = openChannel(topic, onConnection)
    entry.discovery = entry.swarm.join(topic, { server: true, client: true })
  }

  async function openLobbyConnection(pin) {
    if (lobbyConnections.has(pin.id)) return
    const identity = identityStore.load()
    if (!identity || !pinsStore.isCurrentActive(pin)) return

    const topic = channelSecret(identity.number, pin.value)
    const conns = new Map()
    const entry = { swarm: null, conns, peers: new Map(), pinValueHash: pin.valueHash, channelId: topic.toString('hex') }
    lobbyConnections.set(pin.id, entry)
    schedulePinExpiry(pin)

    const onConnection = (conn) => {
      if (lobbyConnections.get(pin.id) !== entry || !pinsStore.isCurrentActive(pin)) {
        conn.destroy?.()
        return
      }
      conn.on('error', () => {})
      const pubKeyHex = conn.remotePublicKey?.toString('hex') ?? null
      // Each requester on a public PIN is its own channel and starts unknown.
      const peer = pubKeyHex && connectionPeer(`${entry.channelId}:${pubKeyHex}`, conn, CONSENT.unknown)
      if (!peer) {
        conn.destroy?.()
        return
      }
      conns.set(pubKeyHex, conn)
      entry.peers.set(pubKeyHex, peer)

      sendEvent('lobby.connected', { pinId: pin.id, pubKeyHex })

      conn.on('data', async (data) => {
        if (lobbyConnections.get(pin.id) !== entry) return
        if (!pinsStore.isCurrentActive(pin)) {
          await expirePin(pin)
          return
        }
        if (peer.consent === CONSENT.denied) return
        const msg = parseMessage(data)
        if (!msg) return

        if (msg.type === 'message' && typeof msg.content === 'string') {
          const shortKey = pubKeyHex.slice(0, 16)
          messagesStore.append(pin.value, {
            from: 'peer', content: msg.content, isMine: false, pubKeyHex: shortKey
          })
          sendEvent('lobby.message', {
            pinId: pin.id, pubKeyHex, shortKey, peer,
            data: { content: msg.content, isMine: false, timestamp: Date.now() }
          })
          await consumeOnce(pin)
        } else if (msg.type === 'file' && typeof msg.data === 'string') {
          const shortKey = pubKeyHex.slice(0, 16)
          messagesStore.append(pin.value, {
            from: 'peer', type: 'file', filename: msg.filename, mimeType: msg.mimeType,
            isMine: false, pubKeyHex: shortKey
          })
          sendEvent('lobby.file', {
            pinId: pin.id, pubKeyHex, shortKey, peer,
            data: {
              filename: msg.filename,
              mimeType: msg.mimeType,
              dataBase64: msg.data,
              isMine: false,
              timestamp: Date.now()
            }
          })
          await consumeOnce(pin)
        } else if (msg.type === 'pin_migrate') {
          // 受け取り側: コンタクト情報を自動更新
          const contact = contactsStore.findByPublicKey(pubKeyHex)
          if (contact && msg.newPin) {
            contactsStore.updatePin(contact.id, msg.newPin)
            sendEvent('contacts.list', { data: buildContacts() })
          }
        }
      })

      conn.on('close', () => {
        if (lobbyConnections.get(pin.id) !== entry || conns.get(pubKeyHex) !== conn) return
        conns.delete(pubKeyHex)
        entry.peers.delete(pubKeyHex)
        sendEvent('lobby.disconnected', { pinId: pin.id, pubKeyHex })
      })
    }
    entry.swarm = openChannel(topic, onConnection)
    entry.discovery = entry.swarm.join(topic, { server: true, client: true })
  }

  function flushMessageQueue(pin, conn) {
    const pending = messageQueue.get(pin.id)
    if (!pending || pending.length === 0) return
    if (!pinsStore.isCurrentActive(pin)) {
      clearPinQueue(pin.id, pin.valueHash)
      return
    }
    const senderIdentity = identityStore.load()
    for (const queued of pending) {
      if (queued.pinValueHash !== pin.valueHash) {
        queueStore.remove(queued.id)
        continue
      }
      conn.write(createMessage(queued.content))
      if (senderIdentity) messagesStore.append(pin.value, { from: senderIdentity.number, content: queued.content, isMine: true })
      sendEvent('message.delivered', { pinId: pin.id, localId: queued.id })
      queueStore.remove(queued.id)
    }
    messageQueue.delete(pin.id)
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
      const msgs = messagesStore.list(c.theirPin)
      const latest = msgs[msgs.length - 1] || null
      const unread = msgs.filter(m => !m.isMine).length
      return { ...c, messageCount: msgs.length, unread, latest }
    })
  }

  async function openContactConnection(contact) {
    const topic = channelSecret(contact.theirNumber, contact.theirPin)
    const swarm = createSwarm(topic)
    contactConnections.set(contact.id, { swarm, conn: null, channelId: topic.toString('hex') })

    sendEvent('peer.status', { contactId: contact.id, status: 'connecting' })

    swarm.join(topic, { server: false, client: true })

    swarm.on('connection', (conn) => {
      conn.on('error', () => {})
      const peer = connectionPeer(topic.toString('hex'), conn, CONSENT.allowed)
      if (!peer) {
        conn.destroy?.()
        return
      }
      const entry = contactConnections.get(contact.id)
      if (entry) {
        entry.conn = conn
        entry.peer = peer
      }

      sendEvent('peer.status', { contactId: contact.id, status: 'connected', peer })

      // コンタクトキューのフラッシュ（信頼している相手にだけ）
      const me = identityStore.load()
      const contactQueue = peer.consent !== CONSENT.allowed ? [] : queueStore.loadAll()
        .filter(i => i.type === 'contact' && i.theirNumber === contact.theirNumber && i.pin === contact.theirPin)
      for (const item of contactQueue) {
        conn.write(createMessage(item.content))
        if (me) messagesStore.append(contact.theirPin, { from: me.number, content: item.content, isMine: true })
        sendEvent('contact.message.sent', { contactId: contact.id, data: { content: item.content, isMine: true, timestamp: Date.now() } })
        queueStore.remove(item.id)
      }

      conn.on('data', (data) => {
        const msg = parseMessage(data)
        if (!msg || msg.type !== 'message') return

        messagesStore.append(contact.theirPin, {
          from: contact.theirNumber, content: msg.content, isMine: false
        })

        sendEvent('contact.message.received', {
          contactId: contact.id,
          peer,
          data: { content: msg.content, isMine: false, timestamp: Date.now() }
        })
      })

      conn.on('close', () => {
        const entry = contactConnections.get(contact.id)
        if (entry) entry.conn = null
        sendEvent('peer.status', { contactId: contact.id, status: 'disconnected' })
      })
    })
  }

  // The peer on a new connection: its key and consent, or null when it is denied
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

  // Set consent for the connected peer on a channel; allowing re-pins its current key.
  // `expectedKey` (full key or a prefix the caller was shown) must match the peer
  // connected now, so a different peer that connected in the meantime is never pinned.
  // The peer object is shared with the connection's handlers, so it is updated in place.
  function setConsent({ pinId, contactId, pubKeyHex, expectedKey, consent }) {
    const lobby = pinId && lobbyConnections.get(pinId)
    let channelId, peer, conn
    if (lobby) {
      if (!pubKeyHex) return null
      channelId = `${lobby.channelId}:${pubKeyHex}`
      peer = lobby.peers.get(pubKeyHex) ?? { key: pubKeyHex }
      conn = lobby.conns.get(pubKeyHex)
    } else {
      const entry = directEntry({ pinId, contactId })
      if (!entry?.peer) return null
      ;({ channelId, peer, conn } = entry)
    }
    if (!expectedKey || !peer.key.startsWith(expectedKey)) return null
    trustStore.set(channelId, peer.key, consent)
    Object.assign(peer, { consent, keyChanged: false })
    if (consent === CONSENT.denied) {
      conn?.destroy?.()
    } else if (!lobby && conn) {
      // Allowed on a direct channel: tell the UI and send what waited for this decision.
      sendEvent('peer.status', { ...(contactId ? { contactId } : { pinId }), status: 'connected', peer })
      const pin = !contactId && pinsStore.findById(pinId)
      if (pin) flushMessageQueue(pin, conn)
    }
    return peer
  }

  function directEntry({ pinId, contactId }) {
    return contactId ? contactConnections.get(contactId) : connections.get(pinId)
  }

  // The trusted state of whoever is connected on a direct PIN or contact right now.
  function connectedPeer({ pinId, contactId }) {
    const entry = directEntry({ pinId, contactId })
    return entry?.conn ? entry.peer : null
  }

  // Receive on every active PIN (the web UI on connect, the MCP server on start).
  function listenAll() {
    return Promise.all(pinsStore.getActive().map(pin => listen(pin).catch(() => {})))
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

  // In-process callers (the MCP server) drive the same engine without a WebSocket.
  return { dispatch, shutdown, listen, listenAll, announced, isConnected, connectedPeer, setConsent }
}

