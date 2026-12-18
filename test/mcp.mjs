/**
 * MCP server: spawns `c0x0 mcp` with an isolated HOME and drives it through the official SDK client.
 * Peer-to-peer delivery between two servers needs the live DHT; see test/mcp-p2p.mjs.
 */

import assert from 'assert'
import fs from 'fs'
import path from 'path'
import { NUMBER_RE } from '../src/core/uri.js'
import { startAgent } from './mcp-client.mjs'

let passed = 0
let failed = 0

async function test(name, fn) {
  try {
    await fn()
    console.log(`  ✓ ${name}`)
    passed++
  } catch (e) {
    console.log(`  ✗ ${name}`)
    console.log(`    ${e.message}`)
    failed++
  }
}

const { client, home, call, stop } = await startAgent('test')

console.log('\nMCP server')

await test('lists the agent tools', async () => {
  const { tools } = await client.listTools()
  assert.deepStrictEqual(
    tools.map(t => t.name).sort(),
    ['check_inbox', 'create_pin', 'read_messages', 'revoke_pin', 'send_message', 'set_consent', 'wait_for_message', 'whoami']
  )
})

await test('initializes an identity on first run', async () => {
  const me = await call('whoami')
  assert.match(me.number, NUMBER_RE)
  assert.deepStrictEqual(me.pins, [])
  assert.ok(fs.existsSync(path.join(home, '.0x0', 'identity.json')))
})

let direct
await test('creates a direct PIN with expiry and a shareable address', async () => {
  direct = await call('create_pin', { label: 'deploy-bot', expires: '1h' })
  assert.match(direct.pin, /^[0-9a-f]{16}$/)
  assert.strictEqual(direct.type, 'direct')
  assert.strictEqual(direct.label, 'deploy-bot')
  const { number } = await call('whoami')
  assert.strictEqual(direct.address, `https://0x0.contact/a#${number}/${direct.pin}`)
  assert.strictEqual(direct.legacy_address, `0x0://${number}/${direct.pin}`)
  const remaining = Date.parse(direct.expires_at) - Date.now()
  assert.ok(remaining > 59 * 60_000 && remaining <= 3_600_000)
})

await test('rejects expires together with once', async () => {
  assert.ok((await call('create_pin', { expires: '1h', once: true })).error)
})

await test('creates a public PIN', async () => {
  const pub = await call('create_pin', { public: true, label: 'inbox' })
  assert.strictEqual(pub.type, 'public')
  assert.strictEqual((await call('whoami')).pins.length, 2)
})

await test('send_message requires exactly one target and a valid address', async () => {
  assert.ok((await call('send_message', { content: 'hi' })).error)
  assert.ok((await call('send_message', { content: 'hi', to: '0x0://x/y', pin: direct.pin })).error)
  assert.ok((await call('send_message', { content: 'hi', to: 'not-an-address' })).error)
  assert.match((await call('send_message', { content: 'hi', to: 'https://example.com/a#0x0-111-2222-3333/abcdef' })).error, /https:\/\/0x0\.contact\/a#.*or 0x0:\/\//)
})

await test('queues a message when nobody is connected to the PIN', async () => {
  const result = await call('send_message', { pin: direct.pin, content: 'are you there?', wait_seconds: 0 })
  assert.strictEqual(result.status, 'queued')
})

await test('queues a message to an offline address (link form) and persists it', async () => {
  const to = 'https://0x0.contact/a#0x0-111-2222-3333/abcdef'
  const result = await call('send_message', { to, content: 'deploy to prod?', wait_seconds: 0 })
  assert.deepStrictEqual(result, { status: 'queued', to })
  const queue = fs.readFileSync(path.join(home, '.0x0', 'queue.jsonl'), 'utf8')
  assert.match(queue, /deploy to prod\?/)
  assert.match(queue, /"theirNumber":"0x0-111-2222-3333"/)
})

await test('accepts the legacy 0x0:// form and answers with the link form', async () => {
  const result = await call('send_message', { to: '0x0://0x0-111-2222-4444/abcdef', content: 'legacy', wait_seconds: 0 })
  assert.deepStrictEqual(result, { status: 'queued', to: 'https://0x0.contact/a#0x0-111-2222-4444/abcdef' })
  const history = await call('read_messages', { to: '0x0://0x0-111-2222-4444/abcdef' })
  assert.strictEqual(history.to, 'https://0x0.contact/a#0x0-111-2222-4444/abcdef')
})

await test('wait_for_message accepts `from` in either form and rejects a non-address', async () => {
  assert.deepStrictEqual(await call('wait_for_message', { timeout_seconds: 1, from: '0x0://0x0-111-2222-3333/abcdef' }), { messages: [], timed_out: true })
  assert.ok((await call('wait_for_message', { timeout_seconds: 1, from: 'nobody' })).error)
})

await test('tool descriptions mention both address forms', async () => {
  const { tools } = await client.listTools()
  const send = tools.find(t => t.name === 'send_message')
  assert.match(send.description, /https:\/\/0x0\.contact\/a#/)
  assert.match(send.description, /0x0:\/\//)
})

await test('a public PIN reply requires the requester key', async () => {
  const pub = (await call('whoami')).pins.find(p => p.type === 'public')
  assert.match((await call('send_message', { pin: pub.pin, content: 'hi' })).error, /peer/)
})

await test('check_inbox reports PINs and no new messages', async () => {
  const inbox = await call('check_inbox')
  assert.deepStrictEqual(inbox.messages, [])
  assert.strictEqual(inbox.pins.length, 2)
})

await test('wait_for_message times out cleanly', async () => {
  const started = Date.now()
  const result = await call('wait_for_message', { timeout_seconds: 1 })
  assert.deepStrictEqual(result, { messages: [], timed_out: true })
  assert.ok(Date.now() - started >= 900)
})

await test('read_messages returns stored history', async () => {
  const result = await call('read_messages', { pin: direct.pin })
  assert.strictEqual(result.pin, direct.pin)
  assert.ok(Array.isArray(result.messages))
})

await test('set_consent needs the full key of a connected or waiting device', async () => {
  assert.match((await call('set_consent', { pin: direct.pin, key: 'ab'.repeat(32), consent: 'allowed' })).error, /is connected or waiting on that channel/)
  assert.ok((await call('set_consent', { pin: direct.pin, key: 'ab'.repeat(8), consent: 'allowed' })).error, 'no prefixes')
  assert.ok((await call('set_consent', { pin: direct.pin, consent: 'allowed' })).error)
  assert.ok((await call('set_consent', { key: 'ab'.repeat(32), consent: 'denied' })).error)
})

await test('creates a peer secret for stable per-channel keys', async () => {
  const { secret } = JSON.parse(fs.readFileSync(path.join(home, '.0x0', 'peer-secret.json'), 'utf8'))
  assert.match(secret, /^[0-9a-f]{64}$/)
})

await test('revoke_pin closes the PIN', async () => {
  assert.deepStrictEqual(await call('revoke_pin', { pin: direct.pin }), { revoked: direct.pin })
  assert.ok(!(await call('whoami')).pins.some(p => p.pin === direct.pin))
  assert.ok((await call('revoke_pin', { pin: direct.pin })).error)
})

await stop()

console.log(`\nMCP server: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
