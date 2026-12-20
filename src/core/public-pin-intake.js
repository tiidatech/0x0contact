import * as trustStore from '../storage/trust.js'
import * as messagesStore from '../storage/messages.js'
import { PUBLIC_PIN_LIMITS } from './receive-limits.js'

// How much a public PIN takes from people I have not answered (docs/adr/0013, 5; the apps keep
// the same numbers in worklet core/lobby-peers.js). Every 0x0 process of this home that serves a
// public PIN (listen, chat, pipe, approve, and the engine behind web and mcp) asks these.

// Is there room for this device on the public PIN whose channel is `channelId` (its topic in hex)?
// Someone already known there always is (a reconnect, a reply waiting for them); a newcomer only
// while fewer than maxRequesters people are kept there. People I removed do not count: they hold
// no chat. Asked before anything is kept about the newcomer, so one turned away leaves no trace.
// (An unreadable trust store reads as empty here; the check that follows lets nobody in then.)
export function roomForRequester(channelId, key) {
  const requesters = trustStore.requesters(channelId)
  if (requesters.some(r => r.key === key)) return true
  return requesters.filter(r => r.consent !== trustStore.CONSENT.denied).length < PUBLIC_PIN_LIMITS.maxRequesters
}

// May one more message from this requester be kept? Always once I have answered them (a reply or
// `approve` allows them); before that, up to maxUnanswered. What is refused is not acknowledged,
// so it stays waiting on their side.
export function mayKeepFrom({ pin, channelId, key }) {
  const shortKey = key.slice(0, 16)
  let theirs
  try {
    theirs = messagesStore.list(pin.value, PUBLIC_PIN_LIMITS.maxUnanswered + 1, shortKey)
  } catch {
    theirs = []
  }
  if (theirs.some(m => m.isMine)) return true
  if (theirs.filter(m => !m.isMine).length < PUBLIC_PIN_LIMITS.maxUnanswered) return true
  try {
    return trustStore.requesters(channelId).some(r => r.key === key && r.consent === trustStore.CONSENT.allowed)
  } catch {
    return false
  }
}
