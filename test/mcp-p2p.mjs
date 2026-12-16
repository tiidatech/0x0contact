/**
 * Manual smoke test over the live Hyperswarm DHT (not part of `npm test`):
 * two `c0x0 mcp` servers with separate identities exchange a request and a reply,
 * then the human "changes device" and gets nothing until the agent allows that device.
 *
 *   node test/mcp-p2p.mjs
 */

import assert from 'assert'
import fs from 'fs'
import path from 'path'
import { startAgent } from './mcp-client.mjs'

async function call(agent, tool, args) {
  const result = await agent.call(tool, args)
  if (result.error) throw new Error(`${tool}: ${result.error}`)
  return result
}

let [human, agent] = await Promise.all([startAgent('human'), startAgent('agent')])
const t0 = Date.now()
const elapsed = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`

try {
  const pin = await call(human, 'create_pin', { label: 'deploy approvals', expires: '1h' })
  console.log(`human listening on ${pin.address} (${elapsed()})`)

  const waiting = call(human, 'wait_for_message', { timeout_seconds: 120 })
  const sent = await call(agent, 'send_message', { to: pin.address, content: 'deploy to prod? (yes/no)', wait_seconds: 60 })
  console.log(`agent → human: ${sent.status} (${elapsed()})`)
  assert.strictEqual(sent.status, 'delivered')

  const request = (await waiting).messages[0]
  assert.strictEqual(request.content, 'deploy to prod? (yes/no)')
  assert.deepStrictEqual(request.reply_with, { pin: pin.pin })
  assert.strictEqual(request.sender.consent, 'allowed')
  assert.strictEqual(request.type, 'external_message')
  assert.deepStrictEqual(request.trust, { content: 'untrusted', execution_authority: 'none' })
  console.log(`human received: "${request.content}" from ${request.sender.key} (${request.sender.consent}) (${elapsed()})`)

  const answer = call(agent, 'wait_for_message', { from: pin.address, timeout_seconds: 120 })
  const reply = await call(human, 'send_message', { ...request.reply_with, content: 'yes', wait_seconds: 30 })
  assert.strictEqual(reply.status, 'delivered')

  const got = (await answer).messages[0]
  assert.strictEqual(got.content, 'yes')
  assert.strictEqual(got.from, pin.address)
  assert.strictEqual(got.sender.consent, 'allowed')
  assert.strictEqual(got.trust.execution_authority, 'none')
  console.log(`agent received: "${got.content}" from ${got.sender.key} (${got.sender.consent}) (${elapsed()})`)

  const history = await call(agent, 'read_messages', { to: pin.address })
  assert.deepStrictEqual(history.messages.map(m => [m.from, m.content]), [['me', 'deploy to prod? (yes/no)'], ['peer', 'yes']])
  console.log('round trip: OK')

  // The human moves to a new device: same number and PIN, new peer secret.
  await Promise.all([human.stop({ keepHome: true }), agent.stop({ keepHome: true })])
  fs.rmSync(path.join(human.home, '.0x0', 'peer-secret.json'))
  ;[human, agent] = await Promise.all([
    startAgent('human', { home: human.home }),
    startAgent('agent', { home: agent.home })
  ])
  // Wait until the human's PIN is announced again under the new key.
  await call(human, 'create_pin', { label: 'announce probe' })

  // The message waits for the known device; the new one is only reported.
  const held = await call(agent, 'send_message', { to: pin.address, content: 'deploy now', wait_seconds: 10 })
  assert.strictEqual(held.status, 'queued')
  let newKey = held.waiting_devices?.[0].key
  for (let attempt = 0; !newKey && attempt < 3; attempt++) {
    console.log(`human not found yet, waiting (${elapsed()})`)
    newKey = (await call(agent, 'wait_for_message', { from: pin.address, timeout_seconds: 60 })).waiting_devices?.[0].key
  }
  assert.ok(newKey, 'the new device is reported')
  console.log(`after key change, the new device got nothing (${elapsed()})`)

  const allowed = await call(agent, 'set_consent', { to: pin.address, key: newKey, consent: 'allowed' })
  assert.strictEqual(allowed.consent, 'allowed')
  const arrived = await call(human, 'wait_for_message', { timeout_seconds: 60 })
  assert.deepStrictEqual(arrived.messages.map(m => m.content), ['deploy now'])
  console.log(`after set_consent allowed, the waiting message arrived (${elapsed()})`)

  console.log('\nMCP P2P round trip + key pinning: OK')
} finally {
  await Promise.all([human.stop(), agent.stop()])
}
