/**
 * Opt-in push, sender side (docs/adr/0011, P0.3), end to end over real Hyperswarm on a local
 * hyperdht testnet. A raw peer stands in for a phone that opted in: it says hello and sends a
 * `push-cap` frame. A `c0x0 mcp` agent stores it and, when a message for that peer is still
 * unacknowledged ~8 s after it was queued and the peer is offline, posts exactly one notify to
 * a local stub relay (ZX0_PUSH_RELAY), not again within 60 s. `cap: null` removes it, and
 * nothing is sent with ZX0_PUSH=off.
 */

import assert from 'assert'
import fs from 'fs'
import http from 'http'
import os from 'os'
import path from 'path'
import { spawn, spawnSync } from 'child_process'
import { fileURLToPath } from 'url'
import Hyperswarm from 'hyperswarm'
import createTestnet from 'hyperdht/testnet.js'
import { channelSecret } from '../src/core/channel.js'
import { createAck, createHello } from '../src/core/legacy-ack.js'
import sodium from 'sodium-native'
import { createPushCapFrame } from '../src/core/push-cap.js'
import { createSodiumPreviewCrypto, openPreview, toBase64Url } from '../src/core/push-preview.js'
import { pushRelayUrl, pushSendingEnabled, PUSH_RELAY_URL } from '../src/core/push-notify.js'
import { startAgent } from './mcp-client.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))

// The public repository has only the CLI: checks against the app, relay or web chat sources run here alone.
const monorepo = fs.existsSync(path.join(here, '../../mobile/android/worklet'))
const testnet = await createTestnet(3)
const cleanup = []
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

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

async function ok(agent, tool, args) {
  const result = await agent.call(tool, args)
  if (result.error) throw new Error(`${tool}: ${result.error}`)
  return result
}

async function waitFor(check, ms = 20_000, what = 'condition') {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (check()) return
    await sleep(50)
  }
  throw new Error(`timed out waiting for ${what}`)
}

// Stub relay: records every request.
const requests = []
const relay = http.createServer((req, res) => {
  let body = ''
  req.on('data', chunk => { body += chunk })
  req.on('end', () => {
    let json = null
    try { json = JSON.parse(body) } catch {}
    requests.push({ method: req.method, url: req.url, body: json, at: Date.now() })
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end('{"ok":true}')
  })
})
await new Promise(resolve => relay.listen(0, '127.0.0.1', resolve))
cleanup.push(() => new Promise(resolve => relay.close(resolve)))
const relayUrl = `http://127.0.0.1:${relay.address().port}`
const env = {
  ZX0_TEST_BOOTSTRAP: testnet.bootstrap.map(n => `${n.host}:${n.port}`).join(','),
  ZX0_PUSH: 'on',
  ZX0_PUSH_RELAY: relayUrl
}

// A phone that opted in: holds the PIN, says hello, sends its capability, ACKs messages.
async function phone(topic, cap, { keyPair, preview } = {}) {
  const swarm = new Hyperswarm({ bootstrap: testnet.bootstrap, ...(keyPair ? { keyPair } : {}) })
  const frames = []
  const conns = []
  swarm.on('connection', conn => {
    conn.on('error', () => {})
    conns.push(conn)
    conn.write(createHello())
    if (cap !== undefined) conn.write(createPushCapFrame(cap, preview))
    conn.on('data', data => {
      let frame
      try { frame = JSON.parse(data.toString()) } catch { return }
      frames.push(frame)
      if (frame.type === 'message' && frame.id) conn.write(createAck(frame.id))
    })
  })
  const discovery = swarm.join(topic, { server: true, client: false })
  await discovery.flushed()
  const peer = {
    keyPair: swarm.keyPair,
    messages: () => frames.filter(f => f.type === 'message'),
    close: () => swarm.destroy()
  }
  cleanup.push(peer.close)
  return peer
}

const capsOf = agent => {
  const file = path.join(agent.home, '.0x0', 'push-caps.json')
  return fs.existsSync(file) ? Object.values(JSON.parse(fs.readFileSync(file, 'utf8')).channels).map(v => typeof v === 'string' ? v : v.cap) : []
}
const notifies = route => requests.filter(r => r.url === '/v3/notify' && r.body?.route === route)

const ROUTE_A = '1'.repeat(64)
const SECRET_A = '2'.repeat(64)
const CAP_A = `0x0push3.${ROUTE_A}.${SECRET_A}`
const ROUTE_B = '3'.repeat(64)
const CAP_B = `0x0push3.${ROUTE_B}.${'4'.repeat(64)}`
const ROUTE_C = '5'.repeat(64)
const SECRET_C = '6'.repeat(64)
const CAP_C = `0x0push3.${ROUTE_C}.${SECRET_C}`

// The bot sends with the default (no ZX0_PUSH at all): it wakes phones that allow it.
const { ZX0_PUSH: _on, ...defaults } = env
const [bot, quiet] = await Promise.all([
  startAgent('push-bot', { env: defaults }),
  startAgent('push-quiet', { env: { ...env, ZX0_PUSH: 'off' } })
])
cleanup.push(() => bot.stop(), () => quiet.stop())

console.log('\nOpt-in push, sender side (ADR 0011, local testnet and stub relay)')

try {
  await test('sending is on unless ZX0_PUSH=off (as in the apps); relay URL from the environment', () => {
    assert.strictEqual(pushRelayUrl({}), PUSH_RELAY_URL)
    assert.strictEqual(pushRelayUrl({ ZX0_PUSH_RELAY: 'http://127.0.0.1:9/' }), 'http://127.0.0.1:9')
    assert.strictEqual(pushRelayUrl({ ZX0_PUSH_RELAY: 'https://relay.example/' }), 'https://relay.example')
    assert.strictEqual(pushRelayUrl({ ZX0_PUSH_RELAY: 'http://relay.example' }), PUSH_RELAY_URL, 'no secret over plain http')
    assert.strictEqual(pushRelayUrl({ ZX0_PUSH_RELAY: 'http://127.0.0.1.evil.example' }), PUSH_RELAY_URL)
    assert.strictEqual(pushSendingEnabled({}), true)
    assert.strictEqual(pushSendingEnabled({ ZX0_PUSH: '' }), true)
    assert.strictEqual(pushSendingEnabled({ ZX0_PUSH: 'on' }), true)
    for (const off of ['off', 'OFF', '0', 'no', 'false', ' off ']) assert.strictEqual(pushSendingEnabled({ ZX0_PUSH: off }), false, off)
  })

  await test('a stored capability gets exactly one notify ~8 s after a message waits for an offline peer', async () => {
    const pinValue = 'c0ffee'
    const number = '0x0-555-0000-0101'
    const topic = channelSecret(number, pinValue)
    const address = `https://0x0.contact/a#${number}/${pinValue}`
    const online = await phone(topic, CAP_A)
    const first = await ok(bot, 'send_message', { to: address, content: 'hello phone', wait_seconds: 30 })
    assert.strictEqual(first.status, 'delivered')
    await waitFor(() => capsOf(bot).includes(CAP_A), 20_000, 'capability to be stored')
    const keyPair = online.keyPair
    await online.close()
    await sleep(2000)
    assert.strictEqual(notifies(ROUTE_A).length, 0, 'delivered messages wake nobody')

    const queuedAt = Date.now()
    const waiting = await ok(bot, 'send_message', { to: address, content: 'wake up', wait_seconds: 1 })
    assert.strictEqual(waiting.status, 'queued')
    await waitFor(() => notifies(ROUTE_A).length > 0, 20_000, 'notify')
    const [notify] = notifies(ROUTE_A)
    assert.ok(notify.at - queuedAt >= 7500, `waited ${notify.at - queuedAt} ms`)
    assert.strictEqual(notify.method, 'POST')
    assert.deepStrictEqual(notify.body, { v: 3, route: ROUTE_A, secret: SECRET_A }, 'only { v, route, secret }')
    const raw = JSON.stringify(notify.body)
    assert.ok(!raw.includes('wake up') && !raw.includes(number) && !raw.includes(pinValue))

    await ok(bot, 'send_message', { to: address, content: 'still there?', wait_seconds: 1 })
    await sleep(12_000)
    assert.strictEqual(notifies(ROUTE_A).length, 1, 'not again within 60 s')

    // The phone comes back (same key), gets what waited, and opts out.
    const back = await phone(topic, null, { keyPair })
    await waitFor(() => back.messages().length >= 2, 60_000, 'queued messages to arrive')
    await waitFor(() => !capsOf(bot).includes(CAP_A), 20_000, 'capability to be dropped')
    await back.close()
    await sleep(2000)
    await ok(bot, 'send_message', { to: address, content: 'after opt-out', wait_seconds: 1 })
    // Past the 60 s window, so only the missing capability can explain no notify.
    await sleep(Math.max(10_000, notify.at + 70_000 - Date.now()))
    assert.strictEqual(notifies(ROUTE_A).length, 1, 'no capability, no notify')
  })

  await test('a phone that asked for previews gets a payload only it can open: { tag, text }', async () => {
    const previewCrypto = createSodiumPreviewCrypto(sodium)
    const keys = previewCrypto.x25519KeyPair()
    const tag = 'AAECAwQFBgcICQoLDA0ODw'
    const preview = { preview: 'full', pk: toBase64Url(keys.publicKey), tag }
    const pinValue = 'beef02'
    const number = '0x0-555-0000-0103'
    const topic = channelSecret(number, pinValue)
    const address = `https://0x0.contact/a#${number}/${pinValue}`
    const online = await phone(topic, CAP_C, { preview })
    const first = await ok(bot, 'send_message', { to: address, content: 'hi', wait_seconds: 30 })
    assert.strictEqual(first.status, 'delivered')
    await waitFor(() => capsOf(bot).includes(CAP_C), 20_000, 'capability to be stored')
    await online.close()
    await sleep(2000)
    const text = 'see you at the station at 7, bring the blue folder please. ' + 'x'.repeat(80)
    await ok(bot, 'send_message', { to: address, content: 'first waiting', wait_seconds: 1 })
    await sleep(50)
    await ok(bot, 'send_message', { to: address, content: text, wait_seconds: 1 })
    await waitFor(() => notifies(ROUTE_C).length > 0, 20_000, 'notify')
    const [notify] = notifies(ROUTE_C)
    assert.deepStrictEqual(Object.keys(notify.body).sort(), ['payload', 'route', 'secret', 'v'])
    assert.ok(!notify.body.payload.includes('station'))
    const opened = openPreview(previewCrypto, keys.secretKey, notify.body.payload)
    assert.deepStrictEqual(opened, { v: 1, tag, text: Array.from(text).slice(0, 100).join('') }, 'newest waiting message, 100 characters')
    assert.strictEqual(openPreview(previewCrypto, previewCrypto.x25519KeyPair().secretKey, notify.body.payload), null)
  })

  await test('with ZX0_PUSH=off the capability is stored but nothing is ever sent', async () => {
    const pinValue = 'dead01'
    const number = '0x0-555-0000-0102'
    const topic = channelSecret(number, pinValue)
    const address = `https://0x0.contact/a#${number}/${pinValue}`
    const online = await phone(topic, CAP_B)
    const first = await ok(quiet, 'send_message', { to: address, content: 'hi', wait_seconds: 30 })
    assert.strictEqual(first.status, 'delivered')
    await waitFor(() => capsOf(quiet).includes(CAP_B), 20_000, 'capability to be stored')
    await online.close()
    await sleep(2000)
    await ok(quiet, 'send_message', { to: address, content: 'quietly', wait_seconds: 1 })
    await sleep(12_000)
    assert.strictEqual(notifies(ROUTE_B).length, 0)
  })

  await test('c0x0 send: a contact that gave its capability is woken once; a first message wakes nobody', async () => {
    const CLI = fileURLToPath(new URL('../bin/c0x0.js', import.meta.url))
    const home = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-push-send-'))
    cleanup.push(() => fs.rmSync(home, { recursive: true, force: true }))
    const options = { env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, ...env } }
    delete options.env.ZX0_HOME
    spawnSync(process.execPath, [CLI, 'init'], options)
    const data = path.join(home, '.0x0')
    const ROUTE_D = '7'.repeat(64)
    const CAP_D = `0x0push3.${ROUTE_D}.${'8'.repeat(64)}`
    const known = { number: '0x0-555-0000-0104', pin: 'ab'.repeat(8) }
    const stranger = { number: '0x0-555-0000-0105', pin: 'cd'.repeat(8) }
    const id = '00000000-0000-4000-8000-000000000001'
    fs.writeFileSync(path.join(data, 'contacts.json'), JSON.stringify([{ id, theirNumber: known.number, theirPin: known.pin, label: '', createdAt: Date.now() }]))
    fs.writeFileSync(path.join(data, 'push-caps.json'), JSON.stringify({ schemaVersion: 1, channels: { [`contact:${id}`]: CAP_D } }))
    const run = (to, content) => new Promise(resolve => {
      const started = Date.now()
      const p = spawn(process.execPath, [CLI, 'send', to.number, to.pin, content], options)
      let text = ''
      for (const stream of [p.stdout, p.stderr]) stream.on('data', d => { text += d })
      p.on('close', () => resolve({ text, ms: Date.now() - started }))
    })
    const before = requests.length
    const [woken, first] = await Promise.all([run(known, 'secret words'), run(stranger, 'hello stranger')])
    const sent = requests.slice(before).filter(r => r.url === '/v3/notify')
    assert.strictEqual(sent.length, 1, 'one notify, for the contact only')
    assert.deepStrictEqual(sent[0].body, { v: 3, route: ROUTE_D, secret: '8'.repeat(64) })
    assert.ok(!JSON.stringify(sent[0].body).includes('secret words'))
    assert.match(woken.text, /queued/, woken.text)
    assert.ok(woken.ms >= 40_000, `waited ${woken.ms} ms for the woken phone`)
    assert.match(first.text, /queued/, first.text)
    assert.ok(first.ms < 30_000, 'a first message waits as before')
    assert.ok(fs.readFileSync(path.join(data, 'queue.jsonl'), 'utf8').includes('secret words'), 'the message stays here, queued')
  })

  if (monorepo) await test('the worklet and CLI share push-cap.js and push-preview.js; push-v3.js equals the relay client', () => {
    const read = p => fs.readFileSync(path.join(here, p), 'utf8')
    assert.strictEqual(read('../src/core/push-preview.js'), read('../../mobile/android/worklet/core/push-preview.js'))
    assert.strictEqual(read('../src/core/push-cap.js'), read('../../mobile/android/worklet/core/push-cap.js'))
    assert.strictEqual(read('../src/core/push-v3.js'), read('../../workers/notification/client/push-v3.js'))
    assert.strictEqual(read('../src/core/push-v3.js'), read('../../mobile/android/worklet/core/push-v3.js'))
  })
} finally {
  for (const fn of cleanup.reverse()) await Promise.resolve().then(fn).catch(() => {})
  await testnet.destroy()
}

console.log(`\nOpt-in push: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
