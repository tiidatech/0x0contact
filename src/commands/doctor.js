import chalk from 'chalk'
import WebSocket from 'ws'
import { createProbe } from '../core/swarm.js'
import { NETWORK_TIMEOUT_MS } from '../core/network-check.js'
import { SIGNAL_URL, webChatEnabled } from '../core/webrtc-host.js'

const TCP_TIMEOUT_MS = 5_000

const ADVICE = {
  ok: ['this network lets 0x0 connect'],
  udp_blocked: [
    'web traffic gets out, but nothing answers over UDP. 0x0 needs outbound UDP to send and to receive',
    'allow outbound UDP (any port) for this machine or sandbox, or run `c0x0 mcp --http` on your own machine and connect the AI to it',
    'web chat needs UDP on this side too, so it does not help here'
  ],
  no_reply: [
    'nothing answers over UDP. 0x0 needs outbound UDP to send and to receive',
    'check that this machine is online, then allow outbound UDP (any port), or run 0x0 somewhere else'
  ]
}

// Any HTTP answer, even a refusal, proves that TCP gets out. Uses the same client and address as
// web chat does, so it adds no new destination; skipped when web chat is off.
function checkWeb() {
  if (!webChatEnabled()) return Promise.resolve('skipped')
  return new Promise(resolve => {
    const ws = new WebSocket(SIGNAL_URL, { handshakeTimeout: TCP_TIMEOUT_MS })
    const done = (result) => {
      resolve(result)
      ws.terminate()
    }
    ws.on('open', () => done('ok'))
    ws.on('unexpected-response', () => done('ok'))
    ws.on('error', () => done('no_reply'))
  })
}

// Says whether 0x0 can work on this network. Reads and writes nothing in the data directory,
// and joins no channel. Exits 1 when it cannot.
export async function cmdDoctor({ json = false } = {}) {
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
