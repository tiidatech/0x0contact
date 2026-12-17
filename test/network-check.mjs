/**
 * Telling "UDP is blocked here" from "the peer is offline": against a bootstrap address that never
 * answers (a blocked network) and a local hyperdht testnet (a working one). The commands run in
 * their own processes with the real 8 s wait, side by side. Every home is temporary.
 */

import assert from 'assert'
import dgram from 'dgram'
import fs from 'fs'
import http from 'http'
import os from 'os'
import path from 'path'
import { spawn } from 'child_process'
import { fileURLToPath } from 'url'
import createTestnet from 'hyperdht/testnet.js'
import { combineStates, watchNetwork } from '../src/core/network-check.js'
import { startAgent } from './mcp-client.mjs'

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '../bin/c0x0.js')
const root = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-network-'))
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const listening = server => new Promise(resolve => server.once('listening', resolve))

// Takes every packet and answers none, like a firewall that drops UDP.
const silent = dgram.createSocket('udp4').on('message', () => {})
silent.bind(0, '127.0.0.1')
await listening(silent)
// Any HTTP answer shows doctor that TCP gets out.
const web = http.createServer((req, res) => res.end()).on('upgrade', (req, socket) => socket.end('HTTP/1.1 404 Not Found\r\n\r\n'))
web.listen(0, '127.0.0.1')
await listening(web)
const testnet = await createTestnet(3)

const BLOCKED = { ZX0_TEST_BOOTSTRAP: `127.0.0.1:${silent.address().port}`, ZX0_WEB_CHAT: 'off' }
const WORKING = { ZX0_TEST_BOOTSTRAP: testnet.bootstrap.map(n => `${n.host}:${n.port}`).join(','), ZX0_WEB_CHAT: 'off' }
const WEB_OK = { ZX0_WEB_CHAT: 'on', ZX0_SIGNAL_URL: `ws://127.0.0.1:${web.address().port}` }
const WEB_DEAD = { ZX0_WEB_CHAT: 'on', ZX0_SIGNAL_URL: 'ws://127.0.0.1:1' }
const NOBODY = ['0x0-111-2222-3333', 'abcdef']

let passed = 0
let failed = 0
async function test(name, fn) {
  try {
    await fn()
    console.log(`  ✓ ${name}`)
    passed++
  } catch (e) {
    console.log(`  ✗ ${name}`)
    console.log(`    ${e.stack || e.message}`)
    failed++
  }
}

// Runs a command until it exits, or for `ms` when it would run on.
let homes = 0
function run(env, args, { home = path.join(root, `h${homes++}`), ms = 40_000 } = {}) {
  const child = spawn(process.execPath, [BIN, '--home', home, ...args], { env: { ...process.env, ...env } })
  let out = ''
  child.stdout.on('data', d => { out += d })
  const timer = setTimeout(() => child.kill('SIGKILL'), ms)
  return new Promise(resolve => child.on('exit', code => { clearTimeout(timer); resolve({ code, out, home }) }))
}

async function ready(env, args, options) {
  const { home } = await run(env, ['setup'])
  return run(env, args, { home, ...options })
}

const fakeSwarm = () => ({ destroyed: false, dht: { stats: { requests: { responses: 0 } } } })

console.log('\nNetwork check')

await test('no reply in time is no_reply, and a late reply turns it into ok', async () => {
  const swarm = fakeSwarm()
  const network = watchNetwork(swarm, { timeoutMs: 100 })
  let recovered = 0
  network.onRecovered(() => recovered++)
  assert.strictEqual(network.state(), 'checking')
  // The watcher's timers never keep a process alive, so this test must.
  assert.strictEqual(await Promise.race([network.settled, sleep(2_000)]), 'no_reply')
  swarm.dht.stats.requests.responses = 1
  assert.strictEqual(network.state(), 'ok')
  await sleep(1_200)
  assert.strictEqual(recovered, 1)
})

await test('a reply settles as ok even when state() sees it first; a destroyed swarm as closed', async () => {
  const swarm = fakeSwarm()
  const network = watchNetwork(swarm, { timeoutMs: 5_000 })
  swarm.dht.stats.requests.responses = 1
  assert.strictEqual(network.state(), 'ok')
  assert.strictEqual(await Promise.race([network.settled, sleep(1_000)]), 'ok')
  const gone = fakeSwarm()
  const watched = watchNetwork(gone, { timeoutMs: 5_000 })
  gone.destroyed = true
  assert.strictEqual(await Promise.race([watched.settled, sleep(1_000)]), 'closed')
})

await test('one swarm that got a reply speaks for all', () => {
  assert.strictEqual(combineStates(['no_reply', 'checking', 'ok']), 'ok')
  assert.strictEqual(combineStates(['no_reply', 'checking']), 'no_reply')
  assert.strictEqual(combineStates(['checking']), 'checking')
  assert.strictEqual(combineStates([]), 'idle')
})

const doctor = ['doctor', '--json']
const [blockedWeb, blockedAll, blockedOff, works, sendBlocked, sendWorks, listenBlocked, listenWorks, chatBlocked, pipeBlocked] = await Promise.all([
  run({ ...BLOCKED, ...WEB_OK }, doctor),
  run({ ...BLOCKED, ...WEB_DEAD }, doctor),
  run(BLOCKED, ['doctor']),
  run({ ...WORKING, ...WEB_OK }, doctor),
  ready(BLOCKED, ['send', ...NOBODY, 'hi']),
  ready(WORKING, ['send', ...NOBODY, 'hi']),
  ready(BLOCKED, ['listen'], { ms: 12_000 }),
  ready(WORKING, ['listen'], { ms: 12_000 }),
  ready(BLOCKED, ['chat', ...NOBODY], { ms: 12_000 }),
  ready(BLOCKED, ['pipe', ...NOBODY], { ms: 12_000 })
])

await test('doctor: UDP blocked but the web reachable', () => {
  const report = JSON.parse(blockedWeb.out)
  assert.deepStrictEqual([report.can_connect, report.result, report.udp, report.web], [false, 'udp_blocked', 'no_reply', 'ok'])
  assert.match(report.advice.join(' '), /outbound UDP/)
  assert.match(report.advice.join(' '), /doc#relay/)
  assert.strictEqual(blockedWeb.code, 1)
})

await test('doctor: the web is checked through HTTPS_PROXY, with its user and password', async () => {
  const asked = []
  const proxy = http.createServer().on('connect', (req, socket) => { asked.push([req.url, req.headers['proxy-authorization']]); socket.end('HTTP/1.1 403 Forbidden\r\n\r\n') })
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
  const report = JSON.parse((await run({ ...BLOCKED, ZX0_WEB_CHAT: 'on', ZX0_SIGNAL_URL: 'wss://signal.test', HTTPS_PROXY: `http://me:p%40ss@127.0.0.1:${proxy.address().port}`, NO_PROXY: '' }, ['doctor', '--json'])).out)
  proxy.close()
  assert.deepStrictEqual(asked, [['signal.test:443', `Basic ${Buffer.from('me:p@ss').toString('base64')}`]])
  assert.strictEqual(report.result, 'no_reply')
  assert.match(report.advice.join(' '), /doc#relay/)
})

await test('doctor: a proxy that never answers does not keep it waiting', async () => {
  const proxy = http.createServer().on('connect', (req, socket) => socket.on('error', () => {}).resume())
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
  const from = Date.now()
  const r = await run({ ...BLOCKED, ZX0_WEB_CHAT: 'on', ZX0_SIGNAL_URL: 'wss://signal.test', HTTPS_PROXY: `http://127.0.0.1:${proxy.address().port}`, NO_PROXY: '' }, ['doctor', '--json'], { ms: 30_000 })
  proxy.close()
  assert.ok(r.code !== null, `ended (${Date.now() - from} ms)`)
  assert.strictEqual(JSON.parse(r.out).web, 'no_reply')
})

await test('doctor: nothing reachable, and web not contacted when web chat is off', () => {
  assert.strictEqual(JSON.parse(blockedAll.out).result, 'no_reply')
  assert.match(blockedOff.out, /udp {2}no reply in 8 s/)
  assert.match(blockedOff.out, /web {2}not checked/)
  assert.strictEqual(blockedOff.code, 1)
})

await test('doctor: a working network exits 0 and leaves no data behind', () => {
  const report = JSON.parse(works.out)
  assert.deepStrictEqual([report.can_connect, report.result], [true, 'ok'])
  assert.ok(report.udp_reply_ms < 8_000)
  assert.strictEqual(works.code, 0)
  assert.ok(!fs.existsSync(works.home))
})

await test('send names the network when UDP is blocked and still queues', () => {
  assert.match(sendBlocked.out, /no reply over UDP/)
  assert.doesNotMatch(sendBlocked.out, /peer offline/)
  assert.match(sendBlocked.out, /queued for delivery/)
  assert.match(fs.readFileSync(path.join(sendBlocked.home, 'queue.jsonl'), 'utf8'), /"hi"/)
})

await test('send still says peer offline on a working network', () => {
  assert.match(sendWorks.out, /peer offline/)
  assert.doesNotMatch(sendWorks.out, /UDP/)
})

await test('listen, chat and pipe say it; a working listen stays quiet', () => {
  assert.match(listenBlocked.out, /no reply over UDP/)
  assert.match(chatBlocked.out, /no reply over UDP/)
  assert.doesNotMatch(listenWorks.out, /UDP|network/)
  const events = pipeBlocked.out.trim().split('\n').map(line => JSON.parse(line))
  assert.deepStrictEqual(events.map(e => [e.type, e.code]), [['error', 'NO_UDP']])
})

await test('MCP: results carry network_problem while UDP is blocked', async () => {
  const agent = await startAgent('blocked', { env: BLOCKED })
  try {
    assert.strictEqual((await agent.call('whoami')).network, 'idle')
    const pin = await agent.call('create_pin', {})
    assert.match(pin.network_problem, /UDP/)
    assert.ok(pin.address)
    const me = await agent.call('whoami')
    assert.strictEqual(me.network, 'no_reply')
    assert.match(me.network_problem, /UDP/)
    const sent = await agent.call('send_message', { to: 'https://0x0.contact/a#0x0-111-2222-3333/abcdef', content: 'hi', wait_seconds: 0 })
    assert.strictEqual(sent.status, 'queued')
    assert.match(sent.network_problem, /UDP/)
    const waited = await agent.call('wait_for_message', { timeout_seconds: 1 })
    assert.strictEqual(waited.timed_out, true)
    assert.match(waited.network_problem, /UDP/)
    assert.match((await agent.call('check_inbox')).network_problem, /UDP/)
  } finally {
    await agent.stop()
  }
})

await test('MCP: a working network says ok and adds nothing else', async () => {
  const agent = await startAgent('working', { env: WORKING })
  try {
    const pin = await agent.call('create_pin', {})
    assert.ok(!('network_problem' in pin) && !('note' in pin))
    const me = await agent.call('whoami')
    assert.strictEqual(me.network, 'ok')
    assert.ok(!('network_problem' in me))
    const waited = await agent.call('wait_for_message', { timeout_seconds: 1 })
    assert.deepStrictEqual(waited, { messages: [], timed_out: true })
  } finally {
    await agent.stop()
  }
})

silent.close()
web.close()
await testnet.destroy()
fs.rmSync(root, { recursive: true, force: true })
console.log(`\nNetwork check: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
