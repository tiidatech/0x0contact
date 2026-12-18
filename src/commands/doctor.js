import chalk from 'chalk'
import WebSocket from 'ws'
import { createProbe } from '../core/swarm.js'
import { NETWORK_TIMEOUT_MS } from '../core/network-check.js'
import { relayUrl } from '../core/relay-setting.js'
import relayClient from '../relay/client.cjs'
import { SIGNAL_URL, webChatEnabled } from '../core/webrtc-host.js'

const TCP_TIMEOUT_MS = 5_000

const RELAY_HINT = 'or use a relay that you or someone you know well runs (ZX0_RELAY): https://0x0.contact/doc#relay'

const ADVICE = {
  ok: ['this network lets 0x0 connect'],
  udp_blocked: [
    'web traffic gets out, but nothing answers over UDP. 0x0 needs outbound UDP to send and to receive',
    'allow outbound UDP (any port) for this machine or sandbox, or run `c0x0 mcp --http` on your own machine and connect the AI to it',
    RELAY_HINT,
    'web chat needs UDP on this side too, so it does not help here'
  ],
  no_reply: [
    'nothing answers over UDP. 0x0 needs outbound UDP to send and to receive',
    'check that this machine is online, then allow outbound UDP (any port), or run 0x0 somewhere else',
    RELAY_HINT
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

const RELAY_ADVICE = {
  ok: ['the relay lets 0x0 connect'],
  relay_unreachable: ['the relay in ZX0_RELAY does not answer, or refuses its password', 'check that `c0x0 relay` runs there, that its HTTPS address is up, and that the password was not replaced']
}

async function checkRelay({ json }) {
  if (!json) console.log(chalk.gray('// checking the relay...'))
  const probe = createProbe()
  const relay = await probe.network.settled
  const replyMs = probe.network.replyMs()
  const result = relay === 'ok' ? 'ok' : 'relay_unreachable'
  if (json) {
    console.log(JSON.stringify({ can_connect: relay === 'ok', result, relay, relay_reply_ms: replyMs, advice: RELAY_ADVICE[result] }, null, 2))
  } else {
    console.log(chalk.gray('relay  ') + (relay === 'ok' ? `ok (${replyMs} ms)` : `no reply in ${NETWORK_TIMEOUT_MS / 1000} s`))
    for (const line of RELAY_ADVICE[result]) console.log(chalk.gray(`// ${line}`))
  }
  await probe.destroy().catch(() => {})
  process.exit(relay === 'ok' ? 0 : 1)
}

// Says whether 0x0 can work on this network. Reads and writes nothing in the data directory,
// and joins no channel. Exits 1 when it cannot.
export async function cmdDoctor({ json = false } = {}) {
  if (relayUrl()) return checkRelay({ json })
  if (!json) console.log(chalk.gray('// checking the network...'))
  const probe = createProbe()
  const [udp, web] = await Promise.all([probe.network.settled, checkWeb()])
  const replyMs = probe.network.replyMs()
  const result = udp === 'ok' ? 'ok' : web === 'ok' ? 'udp_blocked' : 'no_reply'

  if (json) {
    console.log(JSON.stringify({ can_connect: udp === 'ok', result, udp, udp_reply_ms: replyMs, web, advice: ADVICE[result] }, null, 2))
  } else {
    const shown = { ok: 'ok', no_reply: 'no reply', skipped: 'not checked (web chat is off)' }
    console.log(chalk.gray('udp  ') + (udp === 'ok' ? `ok (${replyMs} ms)` : `no reply in ${NETWORK_TIMEOUT_MS / 1000} s`))
    console.log(chalk.gray('web  ') + shown[web])
    for (const line of ADVICE[result]) console.log(chalk.gray(`// ${line}`))
  }

  await Promise.race([probe.destroy().catch(() => {}), new Promise(resolve => setTimeout(resolve, 2_000))])
  process.exit(udp === 'ok' ? 0 : 1)
}
