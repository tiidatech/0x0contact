/**
 * `c0x0 relay` and a 0x0 that reaches the network only through it (ADR 0014), and first contact
 * when the relay's operator tries to pose as the other person. Local hyperdht testnet.
 * OLD_CLI=<path to bin/c0x0.js of 1.6.0 or older> also tests against that version.
 */
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import Hyperswarm from 'hyperswarm'
import createTestnet from 'hyperdht/testnet.js'
import { channelSecret } from '../src/core/channel.js'
import { createProof, pinProof } from '../src/core/pin-proof.js'
import relayClient from '../src/relay/client.cjs'
import relayServer from '../src/relay/server.cjs'
import { startAgent } from './mcp-client.mjs'

const CLI = fileURLToPath(new URL('../bin/c0x0.js', import.meta.url))
const root = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-relay-'))
const cleanups = []
const cleanup = fn => cleanups.push(fn)
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function until(check, what, ms = 30_000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const value = await check()
    if (value) return value
    await sleep(100)
  }
  throw new Error(`timed out waiting for ${what}`)
}

const testnet = await createTestnet(3)
cleanup(() => testnet.destroy())
const { bootstrap } = testnet
const direct = { ZX0_TEST_BOOTSTRAP: bootstrap.map(n => `${n.host}:${n.port}`).join(','), ZX0_RELAY: '' }

const topics = [] // what the operator learns
const TOKEN = 'a-password'
const relay = await relayServer.startRelay({ currentToken: () => TOKEN, bootstrap, onSession: node => { for (const k of ['announce', 'lookup']) node._protocol.on(k, m => topics.push(Buffer.from(m.topic ?? m.target))) } })
cleanup(() => relay.close())
// A bootstrap address that never answers: without the relay this side would reach nobody.
const relayed = { ZX0_RELAY: `ws://127.0.0.1:${relay.port}#${TOKEN}`, ZX0_TEST_BOOTSTRAP: '127.0.0.1:9' }
const agent = async (name, env, options) => { const a = await startAgent(name, { env, ...options }); cleanup(() => a.stop()); return a }
// Not spawnSync: the relay runs in this process.
const run = (args, env) => new Promise(resolve => execFile(process.execPath, [CLI, ...args], { timeout: 30_000, env: { ...process.env, HOME: root, USERPROFILE: root, APPDATA: root, ...env } }, (error, stdout, stderr) => resolve({ status: error ? error.code : 0, stdout, stderr })))

let failed = 0
async function test (name, fn) {
  try { await fn(); console.log(`  ✓ ${name}`) } catch (e) { failed++; console.log(`  ✗ ${name}\n    ${e.stack}`) }
}
const split = address => { const [, number, pin] = /#(.+)\/(.+)$/.exec(address); return { number, pin } }
const texts = r => JSON.stringify(r.messages ?? [])
const message = content => JSON.stringify({ version: '1', type: 'message', id: crypto.randomUUID(), content, timestamp: Date.now() })
const hello = JSON.stringify({ version: '1', type: 'hello', v: 1, features: ['ack'] })

// The operator on a topic. say(conn) returns its first frames.
async function operator (topic, say, { server = false } = {}) {
  const swarm = new Hyperswarm({ bootstrap })
  cleanup(() => swarm.destroy())
  const o = { key: swarm.keyPair.publicKey.toString('hex'), got: [], opened: 0, swarm }
  swarm.on('connection', conn => {
    o.opened++
    conn.on('error', () => {})
    conn.on('data', d => { o.got.push(d.toString()); o.ondata?.(conn, d) })
    for (const frame of say(conn)) conn.write(frame)
  })
  const look = swarm.join(topic, { server, client: !server })
  await look.flushed()
  const again = setInterval(() => { if (!o.opened && !server) look.refresh({ client: true, server: false }).catch(() => {}) }, 1000)
  cleanup(() => clearInterval(again))
  return o
}
const waiting = async (a, key, pin) => ((await a.call('whoami')).waiting_devices ?? []).find(d => (!key || d.key === key) && (!pin || d.pin === pin))
const decide = async (a, args) => assert.ok(!(await a.call('set_consent', args)).error)
const onlyProofs = frames => frames.every(f => JSON.parse(f).type === 'proof')

await test('the setting: TLS and a password are required', () => {
  for (const bad of ['wss://host', 'ws://host#secret', 'https://host#secret', 'nonsense', 'ws://127.0.0.1.example.com#secret']) assert.throws(() => relayClient.parseRelayUrl(bad), /ZX0_RELAY/, bad)
  assert.deepEqual(relayClient.parseRelayUrl('wss://host/x#s-1'), { url: 'wss://host/x', token: 's-1' })
})

await test('doctor checks the relay', async () => {
  const good = await run(['doctor', '--json'], relayed)
  assert.equal(JSON.parse(good.stdout).relay, 'ok', good.stdout + good.stderr)
  assert.equal(good.status, 0)
  const bad = await run(['doctor', '--json'], { ...relayed, ZX0_RELAY: relayed.ZX0_RELAY + 'x' })
  assert.equal(JSON.parse(bad.stdout).result, 'relay_unreachable')
  assert.equal(bad.status, 1)
})

await test('c0x0 relay prints an address that works, and keeps its password until --new-token', async () => {
  const start = async (...args) => {
    const child = spawn(process.execPath, [CLI, 'relay', '--port', '0', ...args], { env: { ...process.env, HOME: root, USERPROFILE: root, APPDATA: root, ...direct } })
    let out = ''
    child.stdout.on('data', d => { out += d })
    const url = await until(() => /ZX0_RELAY='(.+)'/.exec(out)?.[1], 'the address')
    return { url, out, stop: () => new Promise(resolve => { child.once('exit', resolve); child.kill('SIGTERM') }) }
  }
  const one = await start()
  assert.equal((await run(['doctor'], { ZX0_RELAY: one.url })).status, 0)
  await one.stop()
  const two = await start('--url', 'https://me.example/r')
  assert.match(two.url, /^wss:\/\/me\.example\/r#/)
  assert.equal(two.url.split('#')[1], one.url.split('#')[1])
  await two.stop()
  const three = await start('--new-token')
  assert.notEqual(three.url.split('#')[1], one.url.split('#')[1])
  await three.stop()
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(root, '.0x0', 'relay-token.json')).mode & 0o777, 0o600)
})

const a = await agent('a', relayed) // behind the relay
// The real other person, with a 6-character PIN from before 1.8.1 (made ones are 16 since).
const bHome = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-relay-b-'))
const bEnv = { ...process.env, HOME: bHome, USERPROFILE: bHome, APPDATA: bHome }
await new Promise((resolve, reject) => execFile(process.execPath, [CLI, 'init'], { env: bEnv }, err => err ? reject(err) : resolve()))
await new Promise((resolve, reject) => execFile(process.execPath, ['--input-type=module', '-e', `const pins = await import(${JSON.stringify(new URL('../src/storage/pins.js', import.meta.url).href)}); pins.create({ value: 'b0b0b0' })`], { env: bEnv }, err => err ? reject(err) : resolve()))
const b = await agent('b', { ...direct, ZX0_WEB_CHAT: 'off' }, { home: bHome })

await test('both new, long PIN: nothing to confirm', async () => {
  const { address, pin, web_chat: web } = await a.call('create_pin', {})
  assert.equal(pin.length, 16)
  assert.ok(!web, 'no web chat behind a relay')
  assert.equal((await b.call('send_message', { to: address, content: 'hi', wait_seconds: 20 })).status, 'delivered')
  assert.match(texts(await a.call('check_inbox')), /"hi"/)
  assert.equal((await a.call('send_message', { pin, content: 'yo', wait_seconds: 20 })).status, 'delivered')
})

// Without a proof the operator waits for a decision; with a false one it is closed at once and
// never listed (swarm.js).
const forgeries = {
  'says nothing about a proof': [() => [hello, message('evil')], 'waits'],
  'proves only the topic': [(topic) => conn => [createProof({ key: topic }, conn), hello, message('evil')], 'closed'],
  'a made-up proof': [() => () => [JSON.stringify({ version: '1', type: 'proof', mac: 'ab'.repeat(32) }), message('evil')], 'closed'],
  'silent at first': [() => conn => { setTimeout(() => { try { conn.write(message('evil')) } catch {} }, 1000); return [] }, 'waits']
}
for (const [name, [make, outcome]] of Object.entries(forgeries)) {
  await test(`operator first, ${name}: ${outcome}, and the real person still gets in`, async () => {
    topics.length = 0
    const { address, pin } = await a.call('create_pin', {})
    assert.ok(topics.some(t => t.equals(channelSecret(split(address).number, pin))), 'control: the operator knows the topic')
    const topic = channelSecret(split(address).number, pin)
    const made = make(topic)
    const evil = await operator(topic, typeof made === 'function' ? made : () => made)
    if (outcome === 'waits') {
      const seen = await until(() => waiting(a, evil.key), 'the operator to be listed')
      assert.match(seen.first_contact, /whoever runs a relay/)
    } else {
      await until(() => evil.opened > 0, 'the operator to connect')
      await sleep(2000)
      assert.equal(await waiting(a, evil.key), undefined, 'never listed')
    }
    assert.equal((await b.call('send_message', { to: address, content: 'real', wait_seconds: 40 })).status, 'delivered')
    const inbox = texts(await a.call('check_inbox'))
    assert.match(inbox, /"real"/)
    assert.doesNotMatch(inbox, /evil/)
    await a.call('send_message', { pin, content: 'secret', wait_seconds: 20 })
    assert.ok(onlyProofs(evil.got), evil.got.join())
    assert.equal(await waiting(a, evil.key), undefined)
  })
}

await test('operator sends our own proof back, and passes on the real person\'s: both refused', async () => {
  const { address, pin } = await a.call('create_pin', {})
  const topic = channelSecret(split(address).number, pin)
  const mirror = await operator(topic, () => [])
  mirror.ondata = (conn, d) => { try { conn.write(d); conn.write(message('evil')) } catch {} }
  await until(() => mirror.opened > 0, 'the mirror to connect')
  await sleep(2000)
  assert.equal(await waiting(a, mirror.key), undefined, 'closed, never listed')
  await mirror.swarm.destroy()
  // In the middle: the real person's version reaches the operator's server, not the agent.
  const { address: address2, pin: pin2 } = await a.call('create_pin', {})
  const topic2 = channelSecret(split(address2).number, pin2)
  const stolen = []
  const trap = await operator(topic2, () => [], { server: true })
  trap.ondata = (conn, d) => { if (JSON.parse(d).type === 'proof') stolen.push(d) }
  await b.call('send_message', { to: address2, content: 'for a only', wait_seconds: 5 })
  const victim = new Hyperswarm({ bootstrap }) // if b reached the agent first, take a proof from a peer that surely comes to us
  cleanup(() => victim.destroy())
  if (!stolen.length) {
    const conn = victim.dht.connect(trap.swarm.keyPair.publicKey, { keyPair: victim.keyPair })
    conn.on('error', () => {})
    conn.once('open', () => conn.write(createProof(pinProof(split(address2).number, pin2), conn)))
    await until(() => stolen.length, 'a real proof')
  }
  const { address: address3, pin: pin3 } = await a.call('create_pin', {})
  void address3; void pin3
  const replay = await operator(topic2, () => [stolen[0], message('evil')])
  await sleep(6000)
  assert.ok(replay.opened > 0)
  assert.ok(onlyProofs(replay.got), replay.got.join())
  assert.doesNotMatch(texts(await a.call('check_inbox')), /evil/)
})

await test('someone else\'s short PIN, found out by the operator: a valid proof does not count', async () => {
  const number = '0x0-555-0000-0001'
  const pin = 'a1b2c3'
  const evil = await operator(channelSecret(number, pin), conn => [createProof(pinProof(number, pin), conn), hello], { server: true })
  const sent = await a.call('send_message', { to: `https://0x0.contact/a#${number}/${pin}`, content: 'for a friend', wait_seconds: 15 })
  assert.equal(sent.status, 'queued')
  await until(() => waiting(a, evil.key), 'the operator to be listed')
  assert.ok(onlyProofs(evil.got), evil.got.join())
})

await test('a friend with a short PIN: the message goes out after the owner allows the device', async () => {
  const { pins } = await b.call('whoami', {})
  const { address } = pins.find(p => p.pin === 'b0b0b0')
  const sent = await a.call('send_message', { to: address, content: 'first', wait_seconds: 15 })
  assert.equal(sent.status, 'queued')
  const device = sent.waiting_devices[0]
  await decide(a, { to: address, key: device.key, consent: 'allowed' })
  await until(async () => /"first"/.test(texts(await b.call('check_inbox'))), 'the message')
})

await test('an older version (no proof) waits, gets no hello, and gets in once it is allowed', async () => {
  const { address, pin } = await a.call('create_pin', {})
  const older = await operator(channelSecret(split(address).number, pin), () => [hello, message('from-older')])
  const device = await until(() => waiting(a, older.key), 'the device')
  assert.ok(device.first_contact)
  assert.ok(onlyProofs(older.got), older.got.join())
  older.opened = 0 // look again
  await decide(a, { pin, key: older.key, consent: 'allowed' })
  let all = ''
  await until(async () => { all += texts(await a.call('check_inbox')); return all.includes('from-older') }, 'the message', 90_000)
})

if (process.env.OLD_CLI) await test('an older version writes first: waits, nothing is lost, arrives once after it is allowed', async () => {
  const old = await agent('old', direct, { cli: process.env.OLD_CLI })
  const { address, pin } = await a.call('create_pin', {})
  assert.equal((await old.call('send_message', { to: address, content: 'from-old', wait_seconds: 10 })).status, 'queued')
  const device = await until(() => waiting(a, null, pin), 'the device')
  assert.ok(device.first_contact)
  assert.doesNotMatch(texts(await a.call('check_inbox')), /from-old/)
  await decide(a, { pin, key: device.key, consent: 'allowed' })
  let all = ''
  await until(async () => { all += texts(await a.call('check_inbox')); return all.includes('from-old') }, 'the message', 130_000)
  await sleep(3000)
  all += texts(await a.call('check_inbox'))
  assert.equal(all.split('from-old').length, 2)
  assert.equal((await a.call('send_message', { pin, content: 'to-old', wait_seconds: 20 })).status, 'delivered')
})

await test('a denied device stays out, and the real one can still prove itself', async () => {
  const { address, pin } = await a.call('create_pin', {})
  const evil = await operator(channelSecret(split(address).number, pin), () => [hello, message('evil')])
  await until(() => waiting(a, evil.key), 'the operator to be listed')
  await decide(a, { pin, key: evil.key, consent: 'denied' })
  assert.equal((await b.call('send_message', { to: address, content: 'me', wait_seconds: 40 })).status, 'delivered')
  assert.equal(await waiting(a, evil.key), undefined)
})

for (const fn of cleanups.reverse()) await Promise.resolve().then(fn).catch(() => {})
fs.rmSync(root, { recursive: true, force: true })
console.log(failed ? `\n${failed} failed` : '\nrelay: ok')
process.exit(failed ? 1 : 0)
