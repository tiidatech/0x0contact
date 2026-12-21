/**
 * MCP server: spawns `c0x0 mcp` with an isolated HOME and drives it through the official SDK client.
 * Peer-to-peer delivery between two servers needs the live DHT; see test/mcp-p2p.mjs.
 */

import assert from 'assert'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawnSync } from 'child_process'
import { fileURLToPath } from 'url'
import { NUMBER_RE } from '../src/core/uri.js'
import { parseExpiry } from '../src/core/expiry.js'
import { startAgent } from './mcp-client.mjs'

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/c0x0.js')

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

await test('create_pin refuses 0 and lifetimes past 52w, and leaves no PIN behind', async () => {
  const before = (await call('whoami')).pins.length
  for (const expires of ['0h', '53w', '9000h', '99999999w', '1y']) {
    assert.match((await call('create_pin', { expires, label: 'bad' })).error, /from 1h up to 52w/, expires)
  }
  assert.strictEqual((await call('whoami')).pins.length, before)
  assert.ok(!JSON.parse(fs.readFileSync(path.join(home, '.0x0', 'pins.json'), 'utf8')).some(p => p.label === 'bad'))
})

await test('parseExpiry: 52w at most (longer is refused, as everywhere), never 0 or garbage', () => {
  const most = parseExpiry('52w')
  assert.strictEqual(most.expiry, '52w')
  assert.ok(Math.abs(most.expiresAt - Date.now() - 52 * 7 * 86_400_000) < 5000)
  assert.strictEqual(parseExpiry('8736h').expiry, '8736h')
  for (const bad of ['0h', '00d', 'garbage', '30m', 5, '53w', '365d', '8737h', '999w']) {
    assert.throws(() => parseExpiry(bad), /from 1h up to 52w/, String(bad))
  }
  assert.deepStrictEqual(parseExpiry(undefined), { expiry: 'none', expiresAt: null })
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

await test('send_message to my own number is refused, not queued', async () => {
  const { number } = await call('whoami')
  for (const pin of [direct.pin, 'abcdef']) {
    assert.match((await call('send_message', { to: `https://0x0.contact/a#${number}/${pin}`, content: 'me?', wait_seconds: 0 })).error, /your own number/)
  }
  assert.doesNotMatch(fs.readFileSync(path.join(home, '.0x0', 'queue.jsonl'), 'utf8'), /me\?/)
})

await test('set_consent on an address never written to changes nothing and starts no contact', async () => {
  const to = 'https://0x0.contact/a#0x0-222-3333-4444/deadbeefdeadbeef'
  assert.match((await call('set_consent', { to, key: 'b'.repeat(64), consent: 'denied' })).error, /nothing was changed/)
  const file = path.join(home, '.0x0', 'contacts.json')
  assert.ok(!fs.existsSync(file) || !fs.readFileSync(file, 'utf8').includes('0x0-222-3333-4444'))
})

await test('read_messages on a public PIN without peer says why it is empty', async () => {
  const pub = (await call('whoami')).pins.find(p => p.type === 'public')
  const result = await call('read_messages', { pin: pub.pin })
  assert.deepStrictEqual(result.messages, [])
  assert.match(result.note, /`peer`/)
  assert.strictEqual((await call('read_messages', { pin: direct.pin })).note, undefined)
})

await test('public PIN: a reply waits in that requester\'s thread, not in the PIN\'s own list', async () => {
  const pub = (await call('whoami')).pins.find(p => p.type === 'public')
  const peer = 'c'.repeat(64)
  assert.strictEqual((await call('send_message', { pin: pub.pin, peer, content: 'reply that waits', wait_seconds: 0 })).status, 'queued')
  const thread = await call('read_messages', { pin: pub.pin, peer })
  assert.deepStrictEqual(thread.messages.map(m => [m.from, m.content, m.status]), [['me', 'reply that waits', 'queued']])
  assert.strictEqual((await call('read_messages', { pin: pub.pin, peer: peer.slice(0, 16) })).messages.length, 1)
  assert.deepStrictEqual((await call('read_messages', { pin: pub.pin })).messages, [])
  assert.strictEqual((await call('read_messages', { pin: pub.pin, peer: 'd'.repeat(64) })).messages.length, 0)
})

await test('public PIN: a requester denied while away is not written to, and stays denied', async () => {
  const pub = (await call('whoami')).pins.find(p => p.type === 'public')
  const key = 'e'.repeat(64)
  assert.strictEqual((await call('set_consent', { pin: pub.pin, peer: key, key, consent: 'denied' })).consent, 'denied')
  assert.match((await call('send_message', { pin: pub.pin, peer: key, content: 'to a denied one', wait_seconds: 0 })).error, /denied/)
  const trust = JSON.parse(fs.readFileSync(path.join(home, '.0x0', 'trust.json'), 'utf8'))
  assert.deepStrictEqual(Object.values(trust).filter(r => r.key === key).map(r => r.consent), ['denied'])
  assert.doesNotMatch(fs.readFileSync(path.join(home, '.0x0', 'queue.jsonl'), 'utf8'), /to a denied one/)
})

await test('set_consent on my own address says it is mine', async () => {
  const { number } = await call('whoami')
  assert.match((await call('set_consent', { to: `https://0x0.contact/a#${number}/${direct.pin}`, key: 'b'.repeat(64), consent: 'denied' })).error, /your own number/)
})

await test('a second receiver on the same home is refused with one line', () => {
  const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home }
  delete env.ZX0_HOME
  const busy = /^\/\/ another c0x0 mcp already receives for this home \(pid \d+\)\. stop it first$/m
  for (const args of [['mcp'], ['mcp', '--http', '0'], ['listen'], ['web', '--no-open', '--port', '0']]) {
    const run = spawnSync(process.execPath, [CLI, ...args], { env, input: '', encoding: 'utf8', timeout: 30_000 })
    assert.strictEqual(run.status, 1, args.join(' '))
    assert.match(run.stdout + run.stderr, busy, args.join(' '))
  }
})

await test('an agent without --safe on a folder that holds someone\'s PINs says so on stderr; its own folder does not', () => {
  const dir = name => { const d = fs.mkdtempSync(path.join(os.tmpdir(), `0x0-mcp-${name}-`)); made.push(d); return d }
  const made = []
  const warning = /^\/\/ warning: this agent can read and answer every PIN and chat kept in .*\.0x0, your own included\. to give it a number of its own instead: c0x0 mcp --safe --home ~\/\.0x0-agents\/<name>/m
  const run = (home, args, extra = {}) => {
    const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, ZX0_WEB_CHAT: 'off', ...extra }
    if (!('ZX0_HOME' in extra)) delete env.ZX0_HOME
    return spawnSync(process.execPath, [CLI, ...args], { env, input: '', encoding: 'utf8', timeout: 30_000 })
  }
  try {
    // A person's own folder: `init` and a PIN made by hand.
    const person = dir('person')
    run(person, ['init'])
    run(person, ['pin', 'new', '--label', 'family'])
    const plain = run(person, ['mcp'])
    assert.match(plain.stderr, warning)
    assert.strictEqual(plain.stdout, '', 'stdout stays the protocol\'s')
    assert.match(run(person, ['mcp']).stderr, warning, 'every time, until it is settled')
    assert.doesNotMatch(run(person, ['mcp', '--safe']).stderr, /warning/)
    assert.doesNotMatch(run(person, ['--home', path.join(person, '.0x0'), 'mcp']).stderr, /warning/, 'a folder chosen with --home')
    assert.doesNotMatch(run(person, ['mcp'], { ZX0_HOME: path.join(person, '.0x0') }).stderr, /warning/)
    assert.ok(!fs.existsSync(path.join(person, '.0x0', 'agent-home')), 'a person\'s folder is never marked')
    fs.writeFileSync(path.join(person, '.0x0', 'agent-home'), '')
    assert.doesNotMatch(run(person, ['mcp']).stderr, /warning/, 'marked by hand as the agent\'s')

    // A folder an agent started from nothing, with `mcp` or with `setup`: its own, also once it has PINs.
    const fresh = dir('fresh')
    assert.doesNotMatch(run(fresh, ['mcp']).stderr, /warning/)
    assert.ok(fs.existsSync(path.join(fresh, '.0x0', 'agent-home')))
    run(fresh, ['pin', 'new'])
    assert.doesNotMatch(run(fresh, ['mcp']).stderr, /warning/)
    const viaSetup = dir('setup')
    run(viaSetup, ['setup', '--label', 'bot'])
    assert.ok(fs.existsSync(path.join(viaSetup, '.0x0', 'agent-home')))
    assert.doesNotMatch(run(viaSetup, ['mcp']).stderr, /warning/)
    // `setup` on a number that was there before marks nothing.
    const later = dir('later')
    run(later, ['init'])
    run(later, ['setup'])
    assert.ok(!fs.existsSync(path.join(later, '.0x0', 'agent-home')))
    assert.match(run(later, ['mcp']).stderr, warning)
  } finally {
    for (const d of made) fs.rmSync(d, { recursive: true, force: true })
  }
})

await test('--url without --http, or not an https address, is one // line', () => {
  const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home }
  for (const [args, said] of [[['mcp', '--url', 'https://x.example'], /^\/\/ --url and --new-token go with --http$/m], [['relay', '--port', '0', '--url', 'nope'], /^\/\/ --url: not an address/m]]) {
    const run = spawnSync(process.execPath, [CLI, ...args], { env, input: '', encoding: 'utf8', timeout: 30_000 })
    assert.strictEqual(run.status, 1)
    assert.match(run.stderr, said)
    assert.doesNotMatch(run.stderr, /\n\s+at /)
  }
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

await stop({ keepHome: true })

await test('the lock goes with the server; a crashed one\'s lock and a PIN saved with an impossible expiry do not stop the next', async () => {
  const data = path.join(home, '.0x0')
  assert.ok(!fs.existsSync(path.join(data, 'receiver.lock')))
  fs.writeFileSync(path.join(data, 'receiver.lock'), JSON.stringify({ pid: 2 ** 22 + 12345, startedAt: Date.now() }))
  const pins = JSON.parse(fs.readFileSync(path.join(data, 'pins.json'), 'utf8'))
  // As 1.9.3 saved `create_pin {expires: "99999999w"}`: past what Date can show. It counts as no expiry.
  pins.push({ ...pins[0], id: 'huge', value: 'abcdef0123456789', type: 'direct', isActive: true, expiry: '99999999w', expiresAt: 60481797106001680 })
  fs.writeFileSync(path.join(data, 'pins.json'), JSON.stringify(pins))
  const again = await startAgent('test', { home })
  try {
    const huge = (await again.call('whoami')).pins.find(p => p.pin === 'abcdef0123456789')
    assert.strictEqual(huge.expires_at, null)
    assert.ok(Array.isArray((await again.call('check_inbox')).messages))
    assert.notStrictEqual(JSON.parse(fs.readFileSync(path.join(data, 'receiver.lock'), 'utf8')).pid, 2 ** 22 + 12345)
  } finally {
    await again.stop()
  }
})

console.log(`\nMCP server: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
