/**
 * Managed sandboxes (AI agent hosts) that refuse part of what 0x0 needs, with EPERM from the native
 * code (test/fixtures/no-network.cjs fakes it in the commands' own processes):
 * - watching network interfaces (udx_napi_interface_event_init): 0x0 does without and still works;
 * - UDP sockets themselves: no stack trace, the commands say so, messages stay queued.
 * Local hyperdht testnet; every home is temporary.
 */

import assert from 'assert'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { EventEmitter } from 'events'
import { spawn } from 'child_process'
import { fileURLToPath } from 'url'
import createTestnet from 'hyperdht/testnet.js'
import { installNetFallback, isNotPermitted } from '../src/core/net-init.js'
import { startAgent } from './mcp-client.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const BIN = path.join(here, '../bin/c0x0.js')
const FIXTURE = path.join(here, 'fixtures/no-network.cjs')
const root = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-netinit-'))
const testnet = await createTestnet(3)

const WORKING = { ZX0_TEST_BOOTSTRAP: testnet.bootstrap.map(n => `${n.host}:${n.port}`).join(','), ZX0_WEB_CHAT: 'off', ZX0_PUBLIC_RELAYS: '', ZX0_RELAY: '', ZX0_PUSH: 'off' }
const sandbox = fail => ({ ...WORKING, NETINIT_FAIL: fail, NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --require "${FIXTURE}"`.trim() })
const NO_WATCH = sandbox('interfaces')
const NO_UDP = sandbox('interfaces,udp')
const NOBODY = ['0x0-111-2222-3333', 'abcdefabcdefabcd']
const STACK = /^\s+at |EPERM: operation not permitted\n|Error: operation not permitted/m

let passed = 0
let failed = 0
async function test(name, fn) {
  const t = Date.now()
  try {
    await fn()
    console.log(`  ✓ ${name} (${Date.now() - t} ms)`)
    passed++
  } catch (e) {
    console.log(`  ✗ ${name}\n    ${e.stack || e.message}`)
    failed++
  }
}

let homes = 0
function run(env, args, { home = path.join(root, `h${homes++}`), ms = 40_000 } = {}) {
  const child = spawn(process.execPath, [BIN, '--home', home, ...args], { env: { ...process.env, ...env } })
  let out = ''
  let err = ''
  child.stdout.on('data', d => { out += d })
  child.stderr.on('data', d => { err += d })
  const timer = setTimeout(() => child.kill('SIGKILL'), ms)
  return new Promise(resolve => child.on('exit', code => { clearTimeout(timer); resolve({ code, out, err, home }) }))
}

async function ready(env, args, options) {
  const { home } = await run(WORKING, ['setup'])
  return run(env, args, { home, ...options })
}

const split = address => address.match(/#(0x0-[\d-]+)\/([0-9a-f]+)$/).slice(1)
async function arrives(agent, content, ms = 30_000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const r = await agent.call('wait_for_message', { timeout_seconds: Math.max(1, Math.ceil((end - Date.now()) / 1000)) })
    if ((r.messages || []).some(m => m.content === content)) return
  }
  throw new Error(`"${content}" did not arrive`)
}

console.log('\nNetwork initialisation in managed sandboxes')

// A UDX whose watcher throws `error`, loaded the way net-init.js loads the real one.
function fakeUdx(error) {
  class Socket { bind() {} }
  class UDX {
    watchNetworkInterfaces() { throw error }
    networkInterfaces() { throw error }
  }
  return name => ({ 'udx-native': UDX, 'udx-native/lib/socket': Socket })[name]
}

await test('a refused interface watcher becomes one that never changes; other errors still throw', async () => {
  const eperm = Object.assign(new Error('operation not permitted'), { code: 'EPERM' })
  const req = fakeUdx(eperm)
  installNetFallback(req)
  installNetFallback(req) // once only
  const udx = new (req('udx-native'))()
  const watcher = udx.watchNetworkInterfaces(() => assert.fail('no change ever'))
  assert.ok(watcher instanceof EventEmitter)
  assert.ok(Array.isArray(watcher.interfaces))
  assert.strictEqual(watcher.watch(), watcher)
  assert.strictEqual(watcher.unwatch(), watcher)
  watcher.on('change', () => assert.fail('no change ever'))
  await watcher.destroy()
  assert.ok(Array.isArray(udx.networkInterfaces()))
  for (const n of udx.networkInterfaces()) assert.ok([4, 6].includes(n.family) && typeof n.host === 'string')

  const other = fakeUdx(Object.assign(new Error('invalid argument'), { code: 'EINVAL' }))
  installNetFallback(other)
  assert.throws(() => new (other('udx-native'))().watchNetworkInterfaces(), /invalid argument/)
  assert.ok(isNotPermitted(eperm) && isNotPermitted({ code: 'EACCES' }) && !isNotPermitted({ code: 'EADDRINUSE' }) && !isNotPermitted(null))
})

const [doctorNoWatch, doctorNoUdp, doctorNoUdpText, sendNoUdp, sendNoUdpJson, listenNoUdp, chatNoUdp, pipeNoUdp, webNoUdp] = await Promise.all([
  run(NO_WATCH, ['doctor', '--json']),
  run(NO_UDP, ['doctor', '--json']),
  run(NO_UDP, ['doctor']),
  ready(NO_UDP, ['send', ...NOBODY, 'hi']),
  ready(NO_UDP, ['send', '--json', ...NOBODY, 'hi json']),
  ready(NO_UDP, ['listen'], { ms: 12_000 }),
  ready(NO_UDP, ['chat', ...NOBODY], { ms: 12_000 }),
  ready(NO_UDP, ['pipe', ...NOBODY], { ms: 12_000 }),
  ready(NO_UDP, ['web', '--no-open', '--port', '0'], { ms: 12_000 })
])

await test('interfaces not watchable: doctor still reaches the network, and says what it does without', () => {
  const report = JSON.parse(doctorNoWatch.out)
  assert.deepStrictEqual([report.can_connect, report.result, report.udp, report.network_changes], [true, 'ok', 'ok', 'not_watched'], doctorNoWatch.out)
  assert.match(report.advice.join(' '), /udx_napi_interface_event_init: EPERM/)
  assert.strictEqual(doctorNoWatch.code, 0)
  assert.doesNotMatch(doctorNoWatch.err, STACK)
})

await test('interfaces not watchable: a message goes out from such a sandbox and arrives', async () => {
  const peer = await startAgent('peer', { home: fs.mkdtempSync(path.join(root, 'peer-')), env: WORKING })
  try {
    const [number, pin] = split((await peer.call('create_pin', {})).address)
    const { home } = await run(WORKING, ['init'])
    const r = await run(NO_WATCH, ['send', '--json', number, pin, 'from the sandbox'], { home })
    assert.strictEqual(r.code, 0, r.err)
    assert.doesNotMatch(r.err, STACK)
    assert.strictEqual(JSON.parse(r.out.trim().split('\n').at(-1)).status, 'delivered', r.out + r.err)
    await arrives(peer, 'from the sandbox')
  } finally {
    await peer.stop()
  }
})

await test('interfaces not watchable: an agent in such a sandbox receives', async () => {
  const boxed = await startAgent('boxed', { home: fs.mkdtempSync(path.join(root, 'boxed-')), env: NO_WATCH })
  try {
    const [number, pin] = split((await boxed.call('create_pin', {})).address)
    const r = await run(WORKING, ['send', '--json', number, pin, 'into the sandbox'], { home: (await run(WORKING, ['init'])).home })
    assert.strictEqual(JSON.parse(r.out.trim().split('\n').at(-1)).status, 'delivered', r.out + r.err)
    await arrives(boxed, 'into the sandbox')
    assert.strictEqual((await boxed.call('whoami')).network, 'ok')
  } finally {
    await boxed.stop()
  }
})

await test('UDP not permitted: doctor names it, with its own code, and exits 1', () => {
  const report = JSON.parse(doctorNoUdp.out)
  assert.deepStrictEqual([report.can_connect, report.result, report.udp], [false, 'network_not_permitted', 'not_permitted'], doctorNoUdp.out)
  assert.match(report.advice.join(' '), /operation not permitted/)
  assert.match(report.advice.join(' '), /mcp --http/)
  assert.match(report.advice.join(' '), /doc#relay/)
  assert.match(report.advice.join(' '), /ZX0_PUBLIC_RELAYS/)
  assert.strictEqual(doctorNoUdp.code, 1)
  assert.match(doctorNoUdpText.out, /udp {2}not permitted here \(EPERM\)/)
  assert.strictEqual(doctorNoUdpText.code, 1)
  for (const r of [doctorNoUdp, doctorNoUdpText]) assert.doesNotMatch(r.err, STACK)
})

await test('UDP not permitted: send says so in one line, keeps the message queued, exits 0', () => {
  assert.strictEqual(sendNoUdp.code, 0, sendNoUdp.err)
  const lines = sendNoUdp.out.split('\n').filter(line => /not allow the network access/.test(line))
  assert.strictEqual(lines.length, 1, sendNoUdp.out)
  assert.match(lines[0], /^\/\/ .*c0x0 doctor/)
  assert.doesNotMatch(sendNoUdp.out, /no reply over UDP|peer offline/)
  assert.match(sendNoUdp.out, /queued for delivery/)
  assert.match(fs.readFileSync(path.join(sendNoUdp.home, 'queue.jsonl'), 'utf8'), /"hi"/)
  assert.doesNotMatch(sendNoUdp.err, STACK)
  const result = JSON.parse(sendNoUdpJson.out.trim().split('\n').at(-1))
  assert.deepStrictEqual([result.status, result.reason], ['queued', 'network_not_permitted'])
  assert.match(sendNoUdpJson.err, /not allow the network access/)
  assert.strictEqual(sendNoUdpJson.code, 0)
})

await test('UDP not permitted: listen, chat, pipe and web say so, without a stack trace', () => {
  for (const r of [listenNoUdp, chatNoUdp, webNoUdp]) {
    assert.match(r.out, /^\/\/ this environment does not allow the network access 0x0 needs/m, r.out + r.err)
    assert.doesNotMatch(r.out, /no reply over UDP/)
    assert.doesNotMatch(r.err, STACK)
  }
  const events = pipeNoUdp.out.trim().split('\n').map(line => JSON.parse(line))
  assert.deepStrictEqual(events.map(e => [e.type, e.code]), [['error', 'NO_UDP']])
  assert.match(events[0].message, /does not allow the network access 0x0 needs.*operation not permitted/)
  assert.doesNotMatch(pipeNoUdp.err, STACK)
})

await test('UDP not permitted: MCP results say so in network_problem, and send_message queues', async () => {
  const agent = await startAgent('noudp', { home: fs.mkdtempSync(path.join(root, 'noudp-')), env: NO_UDP })
  try {
    const pin = await agent.call('create_pin', {})
    assert.ok(pin.address)
    let me
    for (let i = 0; i < 50 && (me = await agent.call('whoami')).network === 'checking'; i++) await new Promise(resolve => setTimeout(resolve, 100))
    assert.strictEqual(me.network, 'no_reply')
    assert.match(me.network_problem, /does not allow the network access 0x0 needs/)
    assert.match(me.network_problem, /mcp --http/)
    const sent = await agent.call('send_message', { to: `https://0x0.contact/a#${NOBODY.join('/')}`, content: 'hi', wait_seconds: 0 })
    assert.strictEqual(sent.status, 'queued')
    assert.match(sent.network_problem, /operation not permitted/)
  } finally {
    await agent.stop()
  }
})

await testnet.destroy()
fs.rmSync(root, { recursive: true, force: true })
console.log(`\nNetwork initialisation: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
