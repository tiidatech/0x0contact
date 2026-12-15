/**
 * Manual smoke test over the live Hyperswarm DHT (not part of `npm test`):
 * two `c0x0 mcp` servers with separate identities exchange a request and a reply,
 * then the human "changes device" and the agent must refuse to send until allowed.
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
  assert.strictEqual(sent.status, 'sent')

  const request = (await waiting).messages[0]
  assert.strictEqual(request.content, 'deploy to prod? (yes/no)')
  assert.deepStrictEqual(request.reply_with, { pin: pin.pin })
  assert.strictEqual(request.sender.consent, 'allowed')
  assert.strictEqual(request.type, 'external_message')
  assert.deepStrictEqual(request.trust, { content: 'untrusted', execution_authority: 'none' })
  console.log(`human received: "${request.content}" from ${request.sender.key} (${request.sender.consent}) (${elapsed()})`)

  const answer = call(agent, 'wait_for_message', { from: pin.address, timeout_seconds: 120 })
  const reply = await call(human, 'send_message', { ...request.reply_with, content: 'yes', wait_seconds: 30 })
  assert.strictEqual(reply.status, 'sent')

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

  // "queued" only means the human was not found yet; queued messages never go to an unpinned key.
  let refused
  for (let attempt = 0; attempt < 3; attempt++) {
    refused = await agent.call('send_message', { to: pin.address, content: 'deploy now', wait_seconds: 60 })
    if (refused.status !== 'queued') break
    console.log(`human not found yet, retrying (${elapsed()})`)
  }
  assert.match(refused.error ?? JSON.stringify(refused), /not trusted/)
  console.log(`after key change, agent refused to send (${elapsed()})`)

  const newKey = refused.error.match(/key "([0-9a-f]{16})"/)[1]
  const allowed = await call(agent, 'set_consent', { to: pin.address, key: newKey, consent: 'allowed' })
  assert.strictEqual(allowed.consent, 'allowed')
  const resent = await call(agent, 'send_message', { to: pin.address, content: 'deploy now', wait_seconds: 30 })
  assert.strictEqual(resent.status, 'sent')
  console.log(`after set_consent allowed, agent sent again (${elapsed()})`)

  console.log('\nMCP P2P round trip + key pinning: OK')
} finally {
  await Promise.all([human.stop(), agent.stop()])
}
