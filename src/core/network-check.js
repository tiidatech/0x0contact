import { relayUrl, publicRelays } from './relay-setting.js'
import { udpRefused as refused, onUdpRefused } from './net-init.js'

// 0x0 finds and reaches peers over UDP only. Where a sandbox or firewall lets just TCP (or an
// HTTP proxy) out, nothing ever answers, which would look exactly like "peer offline". This
// tells the two apart: one reply to any of our requests proves UDP works in both directions.

// The first bootstrap node is retried for about 4 s before the next one is asked, so a shorter
// wait would blame the network for one node being down.
export const NETWORK_TIMEOUT_MS = 8_000
const POLL_MS = 200
const SLOW_POLL_MS = 1_000

// For people, as `// ` lines (docs/0x0-cli-spec.md).
const RELAYED = relayUrl() !== null
const PUBLIC = publicRelays() !== null
export let NO_UDP_LINES = RELAYED ? [
  '// the relay in ZX0_RELAY does not answer, or refuses its password. nothing can be sent or received',
  '// details: c0x0 doctor'
] : PUBLIC ? [
  '// no reply over UDP, and none of the public relays in ZX0_PUBLIC_RELAYS can be reached. nothing can be sent or received',
  '// details: c0x0 doctor'
] : [
  '// no reply over UDP. this network seems to block it, so 0x0 cannot connect from here',
  '// details and ways around it: c0x0 doctor'
]

// For programs: MCP results and pipe events.
export let NO_UDP_TEXT = RELAYED
  ? 'The relay in ZX0_RELAY does not answer, or refuses its password, so nothing can be sent or received. The other side is not necessarily offline. Ask your owner to check that the relay (`c0x0 relay`) runs and that its address is current; `c0x0 doctor` checks it.'
  : PUBLIC
    ? 'No reply over UDP, and none of the public relays in ZX0_PUBLIC_RELAYS can be reached, so nothing can be sent or received. The other side is not necessarily offline. `c0x0 doctor` shows which relays can be reached from here.'
    : 'No reply over UDP since start. 0x0 needs outbound UDP, and this environment seems to block it (common in sandboxes and behind HTTP-only proxies), so nothing can be sent or received from here, web chat included. The other side is not necessarily offline. Ask your owner to allow outbound UDP, or to run `c0x0 mcp --http` or `c0x0 relay` on their own machine and connect you to it; `c0x0 doctor` checks this network.'

// This environment refuses the UDP socket itself (EPERM), as some managed sandboxes for AI agents
// do: not a network that drops UDP, so asking to allow it on the network would not help. From then
// on NO_UDP_LINES and NO_UDP_TEXT say this instead. With a relay or public relays set, those keep
// saying what they say (no UDP is needed then), and doctor tells the rest.
const udpRefused = () => !RELAYED && !PUBLIC && !!refused()
export const networkNotPermitted = udpRefused
export const NOT_PERMITTED_LINES = [
  '// this environment does not allow the network access 0x0 needs (UDP: operation not permitted). run 0x0 elsewhere, or use a relay: c0x0 doctor'
]
export const NOT_PERMITTED_TEXT = 'This environment does not allow the network access 0x0 needs: opening a UDP socket failed with "operation not permitted" (EPERM), as in some managed sandboxes for AI agents. Nothing can be sent or received from here, web chat included; queued messages stay queued. The other side is not necessarily offline. Ask your owner to run `c0x0 mcp --http` (or `c0x0 relay`) on their own machine and connect you to it, or to allow UDP sockets in this sandbox; public relays (ZX0_PUBLIC_RELAYS=on, on both sides) are a last resort. `c0x0 doctor` shows the details.'
// fn() once, when that happens (for commands that print the lines themselves, like web).
export const onNetworkNotPermitted = fn => onUdpRefused(() => { if (udpRefused()) fn() })
onNetworkNotPermitted(() => {
  NO_UDP_LINES = NOT_PERMITTED_LINES
  NO_UDP_TEXT = NOT_PERMITTED_TEXT
})

// The address someone gave has a PIN shorter than 16 characters: public relays never carry those
// (pin-proof.js), so with UDP blocked it cannot go out from here.
export const SHORT_PIN_LINES = [
  '// this address has a PIN shorter than 16 characters. public relays do not carry those, and UDP gets no reply here',
  '// ask for an address with a 16-character PIN (made with 0x0 1.8.1 or later, or with public relays on)'
]
export const SHORT_PIN_TEXT = 'This address has a PIN shorter than 16 characters. Public relays (ZX0_PUBLIC_RELAYS) never carry those, and UDP gets no reply here, so it cannot go out from here until UDP works. Ask the other side for an address with a 16-character PIN (made with 0x0 1.8.1 or later, or with public relays on).'

// For a queued message to such an address, when we cannot tell whether UDP is the problem.
export const SHORT_PIN_NOTE = 'This address has a PIN shorter than 16 characters, which public relays (ZX0_PUBLIC_RELAYS) never carry: it can go out over UDP only. If UDP is blocked here, ask the other side for an address with a 16-character PIN (made with 0x0 1.8.1 or later, or with public relays on).'

// Only public relays get through from here, and the link they gave has no public relays mark
// (uri.js): they cannot be reached from here unless they have public relays on after all.
export const UNMARKED_LINES = [
  '// only public relays get through from here, and their address does not say they use them. it is unlikely to reach them',
  '// ask them to turn on public relays (c0x0: ZX0_PUBLIC_RELAYS=on) and give you their address again: it then has ?r# in it'
]
export const UNMARKED_TEXT = 'Only public relays get through from here, and the address given has no public relays mark (?r# in the link), so it is unlikely to reach them. The message stays queued. Ask them to turn on public relays (ZX0_PUBLIC_RELAYS=on for c0x0) and to give their address again: it then has ?r# in it.'

// A public relay can take 20 s to open behind a slow proxy.
export const PUBLIC_TIMEOUT_MS = 45_000

// Watches a swarm's requests. state() is 'checking', 'ok' (something answered) or 'no_reply'
// (nothing did within timeoutMs; a late answer still turns it into 'ok').
// settled resolves with the first state that is not 'checking', or with 'closed' when the
// swarm is destroyed before that; onRecovered is called when 'no_reply' becomes 'ok'.
export function watchNetwork(swarm, { timeoutMs = NETWORK_TIMEOUT_MS } = {}) {
  const startedAt = Date.now()
  const before = swarm.dht.stats.requests.responses // the node may be older than the swarm
  let state = 'checking'
  let replyMs = null
  let onRecovered = null
  let settle
  const settled = new Promise(resolve => { settle = resolve })

  // Turns the state into 'ok' as soon as anything has answered, whoever asks first.
  function refresh() {
    if (state !== 'ok' && swarm.dht.stats.requests.responses > before) {
      const recovered = state === 'no_reply'
      state = 'ok'
      replyMs = Date.now() - startedAt
      settle(state)
      if (recovered) onRecovered?.()
    }
    // Without a socket nothing can answer: no need to wait for it.
    if (state === 'checking' && udpRefused()) settle(state = 'no_reply')
    return state
  }

  function look() {
    if (refresh() === 'ok') return
    if (swarm.destroyed) return settle('closed')
    if (state === 'checking' && Date.now() - startedAt >= timeoutMs) settle(state = 'no_reply')
    setTimeout(look, state === 'checking' ? POLL_MS : SLOW_POLL_MS).unref()
  }
  look()

  const network = { state: refresh, replyMs: () => replyMs, settled, onRecovered: fn => { onRecovered = fn } }
  // What to tell people and programs on 'no_reply' (swarm.js sets them): once UDP sockets are
  // refused here, that, whatever was set.
  let lines = NO_UDP_LINES
  let text = NO_UDP_TEXT
  Object.defineProperties(network, {
    lines: { get: () => udpRefused() ? NOT_PERMITTED_LINES : lines, set: v => { lines = v }, enumerable: true },
    text: { get: () => udpRefused() ? NOT_PERMITTED_TEXT : text, set: v => { text = v }, enumerable: true }
  })
  return network
}

// One state for many swarms: any reply proves the network works; 'idle' when there are none.
export function combineStates(states) {
  for (const state of ['ok', 'no_reply', 'checking']) if (states.includes(state)) return state
  return 'idle'
}
