// ADR 0005 section 4 over real Hyperswarm connections on a local DHT testnet
// (no public network): a v2 route delivers only to the holder of the route key.
import assert from 'assert'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawnSync } from 'child_process'
import { fileURLToPath } from 'url'
import Hyperswarm from 'hyperswarm'
import createTestnet from 'hyperdht/testnet.js'
import { buildInvitation, generateRootSecret, routeKeyPair, routeTopic } from '../src/core/identity-v2.js'
import { openRoute, sendToInvitation } from '../src/core/route-v2.js'
import { parseMessage } from '../src/core/message.js'

const testnet = await createTestnet(3)
const swarmOptions = { bootstrap: testnet.bootstrap }
const receiverRoot = generateRootSecret()
const senderRoot = generateRootSecret()
const invitation = buildInvitation(routeKeyPair(receiverRoot, 0), { kind: 'direct' })
const topic = routeTopic(routeKeyPair(receiverRoot, 0).publicKey)
const cleanup = []
let passed = 0

// A peer that knows the invitation, joins the topic and records anything it is sent.
async function startImpostor() {
  const swarm = new Hyperswarm(swarmOptions)
  const received = []
  swarm.on('connection', conn => {
    conn.on('error', () => {})
    conn.on('data', data => received.push(data.toString()))
  })
  await swarm.join(topic, { server: true, client: false }).flushed()
  cleanup.push(() => swarm.destroy())
  return { received, close: () => swarm.destroy() }
}

const send = (content, timeoutMs) =>
  sendToInvitation(invitation, content, { rootSecret: senderRoot, contactIndex: 0, timeoutMs, flushMs: 1000, swarmOptions })

try {
  // 1. Only an impostor is on the topic: nothing is sent and the impostor gets nothing.
  const impostor = await startImpostor()
  const alone = await send('for the real receiver only', 8000)
  assert.equal(alone.status, 'unreachable')
  assert.ok(alone.rejected >= 1, 'the impostor was found and refused')
  assert.deepEqual(impostor.received, [])
  passed++

  // 2. The real receiver joins too: the message reaches it, and still not the impostor.
  const received = []
  const route = await openRoute(receiverRoot, 0, conn => {
    conn.on('data', data => received.push(parseMessage(data)))
  }, swarmOptions)
  cleanup.push(() => route.close())
  const delivered = await send('hello over v2', 15000)
  assert.equal(delivered.status, 'sent')
  for (let i = 0; i < 30 && received.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(received.length, 1)
  assert.equal(received[0].content, 'hello over v2')
  assert.deepEqual(impostor.received, [])
  passed++

  // 3. Altered or expired invitations are refused before any network use.
  const altered = invitation.replace('kind=direct', 'kind=request')
  assert.equal((await sendToInvitation(altered, 'x', { rootSecret: senderRoot, contactIndex: 0, swarmOptions })).status, 'invalid')
  passed++
} finally {
  for (const close of cleanup.reverse()) await close().catch(() => {})
  await testnet.destroy()
}

// 4. CLI: `route` exists only with ZX0_IDENTITY_V2=on and never overwrites the root.
{
  const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '../bin/c0x0.js')
  const home = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-route-'))
  const run = (args, flag = 'on') => spawnSync(process.execPath, [bin, ...args], { env: { ...process.env, ZX0_HOME: home, ZX0_IDENTITY_V2: flag }, encoding: 'utf8' })
  assert.notEqual(run(['route', 'list'], 'off').status, 0)
  assert.equal(run(['route', 'new']).status, 1, 'no root yet')
  assert.equal(run(['route', 'init']).status, 0)
  const rootFile = fs.readFileSync(path.join(home, 'root-identity.json'), 'utf8')
  assert.equal(run(['route', 'init']).status, 0)
  assert.equal(fs.readFileSync(path.join(home, 'root-identity.json'), 'utf8'), rootFile)
  const created = run(['route', 'new', '--request', '--expires', '7d'])
  assert.match(created.stdout, /^0x0:\/\/v2\/[a-z2-7]{52}\?kind=request&exp=\d+&sig=/)
  assert.equal(run(['route', 'new', '--expires', '1y']).status, 1)
  assert.equal(run(['route', 'revoke', '0']).status, 0)
  assert.equal(run(['route', 'revoke', '0']).status, 1)
  assert.match(run(['route', 'list']).stdout, /0\s+request\s+revoked/)
  assert.equal(run(['route', 'send', 'not-an-invitation', 'hi']).status, 1)
  fs.rmSync(home, { recursive: true, force: true })
  passed++
}

console.log(`route v2 network tests: ${passed} passed`)
