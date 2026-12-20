import { createMessage } from './message.js'
import { createAckSender } from './legacy-ack.js'
import * as queueStore from '../storage/queue.js'
import * as messagesStore from '../storage/messages.js'
import * as identityStore from '../storage/identity.js'

// Replies to a requester on a public PIN (docs/adr/0013, 4). A requester is only ever reached
// when it connects to us (nobody is looked for on a public PIN), so a reply waits in the outbox
// (queue.jsonl: type 'pin' with `peer`, their full key) until that requester is connected to a
// 0x0 process of this home (listen, approve, mcp, web) and confirms it (ADR 0010).

export const KEY_RE = /^[0-9a-f]{64}$/

export function queueReply(pin, peer, content, localId = null) {
  return queueStore.append({ type: 'pin', pinId: pin.id, pinValueHash: pin.valueHash, peer, content, localId })
}

export function pendingReplies(pin, peer) {
  return queueStore.loadAll().filter(i => i.type === 'pin' && i.pinId === pin.id && i.pinValueHash === pin.valueHash && i.peer === peer)
}

// The outbox of one requester on one PIN. attach(conn) says hello; flush(conn) writes what waits.
// onDelivered(item, { acked }) runs once it left the outbox; it is kept in the requester's thread
// by the process that took it out, so a reply confirmed to two processes is kept once.
export function replySender(pin, peer, { onDelivered = () => {}, setTimer } = {}) {
  return createAckSender({
    pending: () => pendingReplies(pin, peer),
    encode: item => createMessage(item.content, item.id),
    delivered: (item, info) => {
      if (queueStore.remove(item.id)) {
        const me = identityStore.load()
        messagesStore.append(pin.value, {
          from: me?.number ?? '', content: item.content, isMine: true,
          pubKeyHex: peer.slice(0, 16), timestamp: item.timestamp, localId: item.id
        })
      }
      onDelivered(item, info)
    },
    ...(setTimer ? { setTimer } : {})
  })
}
