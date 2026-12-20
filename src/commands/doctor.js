import chalk from 'chalk'
import WebSocket from 'ws'
import { createProbe } from '../core/swarm.js'
import { NETWORK_TIMEOUT_MS } from '../core/network-check.js'
import { udpRefused, interfacesFixed } from '../core/net-init.js'
import { relayUrl, publicRelays } from '../core/relay-setting.js'
import { useRelay } from '../public-relays/nostr.js'
import relayClient from '../relay/client.cjs'
import { SIGNAL_URL, webChatEnabled } from '../core/webrtc-host.js'

const TCP_TIMEOUT_MS = 5_000

const RELAY_HINT = 'or use a relay that you or someone you know well runs (ZX0_RELAY): https://0x0.contact/doc#relay'
const PUBLIC_HINT = 'last resort, only if your owner agrees: public relays run by strangers, on both sides (ZX0_PUBLIC_RELAYS=on). They cannot read messages, but see IP addresses and when: https://0x0.contact/doc#public-relays'

const ADVICE = {
  ok: ['this network lets 0x0 connect'],
  udp_blocked: [
    'web traffic gets out, but nothing answers over UDP. 0x0 needs outbound UDP to send and to receive',
    'allow outbound UDP (any port) for this machine or sandbox, or run `c0x0 mcp --http` on your own machine and connect the AI to it',
    RELAY_HINT,
    PUBLIC_HINT,
    'web chat needs UDP on this side too, so it does not help here'
  ],
  network_not_permitted: [
    'this environment does not allow the network access 0x0 needs: opening a UDP socket fails with "operation not permitted" (EPERM). Some managed sandboxes for AI agents do this. It is not the other side being offline',
    'allow UDP sockets (outbound, any port) in this sandbox, or run `c0x0 mcp --http` on your own machine and connect the AI to it',
    RELAY_HINT,
    PUBLIC_HINT,
    'web chat needs UDP on this side too, so it does not help here'
  ],
  no_reply: [
    'nothing answers over UDP. 0x0 needs outbound UDP to send and to receive',
    'check that this machine is online, then allow outbound UDP (any port), or run 0x0 somewhere else',
    RELAY_HINT,
    PUBLIC_HINT
  ]
}

// Any HTTP answer, even a refusal, proves that TCP gets out. Uses the same client and address as
// web chat does, so it adds no new destination; skipped when web chat is off. Through HTTPS_PROXY if
// one is set: in a sandbox that is the only way out, and a relay is reached the same way.
function checkWeb() {
  if (!webChatEnabled()) return Promise.resolve('skipped')
  return new Promise(resolve => {
    const agent = relayClient.proxyAgent(new URL(SIGNAL_URL), 20_000)
    const ws = new WebSocket(SIGNAL_URL, { handshakeTimeout: TCP_TIMEOUT_MS, agent })
    ws.on('close', () => agent?.giveUp())
    const done = (result) => {
      resolve(result)
      ws.terminate()
    }
    ws.on('open', () => done('ok'))
    ws.on('unexpected-response', () => done('ok'))
    ws.on('error', () => done('no_reply'))
  })
}

const PUBLIC_WAIT_MS = 45_000 // behind a slow proxy one takes up to 20 s

// ZX0_PUBLIC_RELAYS: which of them can be reached from here, and how fast. Opens a connection to
// each and asks nothing.
async function checkPublic(urls) {
  const used = urls.map(url => useRelay(url))
  const from = Date.now()
  const results = await Promise.all(used.map(({ relay }) => new Promise(resolve => {
    if (relay.ready) return resolve(0)
    const t = setTimeout(() => resolve(null), PUBLIC_WAIT_MS)
    relay.once('ready', () => { clearTimeout(t); resolve(Date.now() - from) })
  })))
  for (const u of used) u.release()
  return urls.map((url, i) => ({ relay: new URL(url).host, ms: results[i] }))
}

const PUBLIC_ADVICE = {
  some: 'public relays (ZX0_PUBLIC_RELAYS) can be reached. The other side needs them too, with at least one of these, and the address must have a 16-character PIN: PINs made before 1.8.1 are shorter, so make a new one',
  none: 'none of the public relays in ZX0_PUBLIC_RELAYS can be reached from here'
}

const RELAY_ADVICE = {
  ok: ['the relay lets 0x0 connect'],
  relay_invalid: ['set ZX0_RELAY to the relay address that `c0x0 relay` printed (wss://host#password), or unset it'],
  relay_unreachable: ['the relay in ZX0_RELAY does not answer, or refuses its password', 'check that `c0x0 relay` runs there, that its HTTPS address is up, and that the password was not replaced']
}

async function checkRelay({ json }) {
  let probe
  try {
    probe = createProbe()
  } catch (error) {
    // ZX0_RELAY is set to something that is not a relay address: the very thing to report here.
    const advice = [error.message, ...RELAY_ADVICE.relay_invalid]
    if (json) console.log(JSON.stringify({ can_connect: false, result: 'relay_invalid', relay: 'invalid', advice }, null, 2))
    else {
      console.log(chalk.gray('relay  ') + 'invalid address in ZX0_RELAY')
      for (const line of advice) console.log(chalk.gray(`// ${line}`))
    }
    process.exit(1)
  }
  if (!json) console.log(chalk.gray('// checking the relay...'))
  const urls = publicRelays()
  const [relay, reached] = await Promise.all([probe.network.settled, urls ? checkPublic(urls) : null])
  const replyMs = probe.network.replyMs()
  const result = relay === 'ok' ? 'ok' : 'relay_unreachable'
  const pub = publicReport(reached)
  if (json) {
    console.log(JSON.stringify({ can_connect: relay === 'ok' || !!pub?.ok, result, relay, relay_reply_ms: replyMs, ...pub?.json, advice: [...RELAY_ADVICE[result], ...(pub?.advice ?? [])] }, null, 2))
  } else {
    console.log(chalk.gray('relay  ') + (relay === 'ok' ? `ok (${replyMs} ms)` : `no reply in ${NETWORK_TIMEOUT_MS / 1000} s`))
    if (pub) console.log(chalk.gray('public relays  ') + pub.line)
    for (const line of [...RELAY_ADVICE[result], ...(pub?.advice ?? [])]) console.log(chalk.gray(`// ${line}`))
  }
  await probe.destroy().catch(() => {})
  process.exit(relay === 'ok' || pub?.ok ? 0 : 1)
}

// Set, but to nothing usable: say so rather than leave it off without a word.
const publicIgnored = () => !publicRelays() && !!(process.env.ZX0_PUBLIC_RELAYS || '').trim() && !/^(off|0|no|false)$/i.test(process.env.ZX0_PUBLIC_RELAYS.trim())

function publicReport(reached) {
  if (!reached && publicIgnored()) return { ok: false, line: 'ignored: no wss:// address in ZX0_PUBLIC_RELAYS', json: { public_relays: 'ignored' }, advice: ['ZX0_PUBLIC_RELAYS is set but holds no wss:// address, so public relays are off. Use on, or wss:// addresses separated by spaces'] }
  if (!reached) return null
  const up = reached.filter(r => r.ms !== null)
  return {
    ok: up.length > 0,
    line: `${up.length} of ${reached.length}` + (up.length ? ` (${up.map(r => `${r.relay} ${r.ms} ms`).join(', ')})` : ` in ${PUBLIC_WAIT_MS / 1000} s`),
    json: { public_relays: reached.map(r => ({ relay: r.relay, reached: r.ms !== null, ms: r.ms })) },
    advice: [up.length ? PUBLIC_ADVICE.some : PUBLIC_ADVICE.none]
  }
}

// Says whether 0x0 can work on this network. Reads and writes nothing in the data directory,
// and joins no channel. Exits 1 when it cannot.
export async function cmdDoctor({ json = false } = {}) {
  if (relayUrl()) return checkRelay({ json })
  if (!json) console.log(chalk.gray('// checking the network...'))
  const probe = createProbe()
  const urls = publicRelays()
  const [udp, web, reached] = await Promise.all([probe.network.settled, checkWeb(), urls ? checkPublic(urls) : null])
  const replyMs = probe.network.replyMs()
  const refused = udp !== 'ok' && !!udpRefused()
  const result = udp === 'ok' ? 'ok' : refused ? 'network_not_permitted' : web === 'ok' ? 'udp_blocked' : 'no_reply'
  const pub = publicReport(reached)
  // With public relays set, the hint to set them is no news.
  const advice = [...ADVICE[result].filter(line => !(pub && line === PUBLIC_HINT)), ...(pub?.advice ?? [])]
  // The sandbox would not let the node watch for a new network (net-init.js): it works without.
  if (interfacesFixed()) advice.push('this environment does not let 0x0 watch for network changes (udx_napi_interface_event_init: EPERM). 0x0 works without it, but notices a new network only when restarted')

  if (json) {
    console.log(JSON.stringify({ can_connect: udp === 'ok' || !!pub?.ok, result, udp: refused ? 'not_permitted' : udp, udp_reply_ms: replyMs, web, ...(interfacesFixed() ? { network_changes: 'not_watched' } : {}), ...pub?.json, advice }, null, 2))
  } else {
    const shown = { ok: 'ok', no_reply: 'no reply', skipped: 'not checked (web chat is off)' }
    console.log(chalk.gray('udp  ') + (udp === 'ok' ? `ok (${replyMs} ms)` : refused ? 'not permitted here (EPERM)' : `no reply in ${NETWORK_TIMEOUT_MS / 1000} s`))
    console.log(chalk.gray('web  ') + shown[web])
    if (pub) console.log(chalk.gray('public relays  ') + pub.line)
    for (const line of advice) console.log(chalk.gray(`// ${line}`))
  }

  await Promise.race([probe.destroy().catch(() => {}), new Promise(resolve => setTimeout(resolve, 2_000))])
  process.exit(udp === 'ok' || pub?.ok ? 0 : 1)
}
