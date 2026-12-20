/**
 * ADR 0012 in the CLI: the one-shot commands and the MCP server only talk to the device they
 * know on an address (local hyperdht testnet), history is kept per contact and migrated once,
 * and typed short contact ids are never ambiguous. Every home is temporary.
 */

import assert from 'assert'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawn } from 'child_process'
import { fileURLToPath } from 'url'
import Hyperswarm from 'hyperswarm'
import createTestnet from 'hyperdht/testnet.js'
import { channelSecret } from '../src/core/channel.js'
import { resolveContactRef } from '../src/core/contact-ref.js'
import { createAck, createHello } from '../src/core/legacy-ack.js'
import { createMessage } from '../src/core/message.js'
import { hashPin } from '../src/core/pin.js'
import { startAgent } from './mcp-client.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))

// The public repository has only the CLI: checks against the app, relay or web chat sources run here alone.
const monorepo = fs.existsSync(path.join(here, '../../mobile/android/worklet'))
const BIN = path.join(here, '../bin/c0x0.js')
const root = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-peer-trust-'))
const testnet = await createTestnet(3)
const env = { ZX0_TEST_BOOTSTRAP: testnet.bootstrap.map(n => `${n.host}:${n.port}`).join(','), ZX0_WEB_CHAT: 'off' }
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

async function waitFor(check, what, ms = 30_000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (check()) return
    await sleep(50)
  }
  throw new Error(`timed out waiting for ${what}`)
}

// A command in its own process; resolves with its exit code and output. `child` can be written to.
function start(home, ...args) {
  const child = spawn(process.execPath, [BIN, '--home', home, ...args], { env: { ...process.env, ...env } })
  const result = { child, out: '' }
  child.stdout.on('data', d => { result.out += d })
  child.stderr.on('data', () => {})
  result.done = new Promise(resolve => child.on('close', code => { result.code = code; resolve(result) }))
  cleanup.push(() => child.kill())
  return result
}
const run = (home, ...args) => start(home, ...args).done

// A raw device holding an address. Records everything it is sent and talks at once.
async function device(topic, keyPair) {
  const swarm = new Hyperswarm({ bootstrap: testnet.bootstrap, ...(keyPair ? { keyPair } : {}) })
  const d = { keyPair: swarm.keyPair, frames: [], opened: 0, close: () => swarm.destroy() }
  swarm.on('connection', conn => {
    d.opened++
    conn.on('error', () => {})
    conn.write(createHello())
    conn.write(createMessage('hello from the device'))
    conn.on('data', data => {
      const frame = JSON.parse(data.toString())
      d.frames.push(frame)
      if (frame.type === 'message' && frame.id) conn.write(createAck(frame.id))
    })
  })
  d.texts = () => d.frames.filter(f => f.type === 'message').map(f => f.content)
  await swarm.join(topic, { server: true, client: false }).flushed()
  cleanup.push(d.close)
  return d
}

const read = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
const PIN = 'a1b2c3'
// Each side's proof of the PIN goes first on every connection (swarm.js), before any decision;
// nothing else may reach a device that was turned away.
const afterProof = frames => frames.filter(f => f.type !== 'proof')

console.log('\nPeer trust and contact history (ADR 0012)')

try {
  await test('short contact ids: none, one or ambiguous; empty never matches', () => {
    const contacts = [{ id: 'abc1-x' }, { id: 'abc2-x' }, { id: 'abc' }]
    assert.deepStrictEqual(resolveContactRef(contacts, 'abc1'), { status: 'one', contact: contacts[0] })
    assert.strictEqual(resolveContactRef(contacts, 'abc').contact, contacts[2], 'a full id wins')
    assert.strictEqual(resolveContactRef(contacts, 'ab').status, 'ambiguous')
    for (const ref of ['', '  ', 'zz', undefined, null]) assert.strictEqual(resolveContactRef(contacts, ref).status, 'none')
    assert.strictEqual(resolveContactRef([contacts[0]], '').status, 'none', 'also with a single contact')
  })

  await test('contact label/remove: short id works, ambiguous and empty change nothing and fail', async () => {
    const home = path.join(root, 'ids')
    fs.mkdirSync(home)
    const contacts = ['aaaa1111', 'aaaa2222', 'bbbb3333'].map((id, i) => ({ id, theirNumber: `0x0-111-1111-000${i}`, theirPin: PIN, label: '' }))
    fs.writeFileSync(path.join(home, 'contacts.json'), JSON.stringify(contacts))
    const ids = () => JSON.parse(fs.readFileSync(path.join(home, 'contacts.json'), 'utf8')).map(c => c.id)
    for (const ref of ['aaaa', '']) {
      const result = await run(home, 'contact', 'remove', ref)
      assert.strictEqual(result.code, 1)
      assert.strictEqual(ids().length, 3)
    }
    assert.strictEqual((await run(home, 'contact', 'label', 'aaaa', 'x')).code, 1)
    assert.strictEqual((await run(home, 'contact', 'label', 'aaaa1', 'ann')).code, 0)
    assert.strictEqual((await run(home, 'contact', 'remove', 'aaaa2')).code, 0)
    assert.deepStrictEqual(ids(), ['aaaa1111', 'bbbb3333'])
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(home, 'contacts.json'), 'utf8'))[0].label, 'ann')
  })

  await test('two commands at once migrate shared history once; own PIN and contacts are separate', async () => {
    const home = path.join(root, 'migrate')
    const log = path.join(home, 'messages', hashPin(PIN), 'log.jsonl')
    fs.mkdirSync(path.dirname(log), { recursive: true })
    await run(home, 'init')
    fs.rmSync(path.join(home, 'history-migration.json'), { force: true }) // as before the update
    const me = JSON.parse(fs.readFileSync(path.join(home, 'identity.json'), 'utf8')).number
    fs.writeFileSync(path.join(home, 'pins.json'), JSON.stringify([{ id: 'p1', value: PIN, valueHash: hashPin(PIN), label: '', expiry: 'none', expiresAt: null, type: 'direct', createdAt: 1, isActive: true }]))
    fs.writeFileSync(path.join(home, 'contacts.json'), JSON.stringify([{ id: 'ann', theirNumber: '0x0-111-1111-1111', theirPin: PIN, label: 'ann' }]))
    const entry = (id, from, content, isMine) => ({ id, from, timestamp: Number(id), isMine, content })
    fs.writeFileSync(log, [entry('1', '0x0-111-1111-1111', 'from ann', false), entry('2', me, 'mine', true), entry('3', 'peer', 'to my pin', false)].map(m => JSON.stringify(m)).join('\n') + '\n')

    const results = await Promise.all([run(home, 'read', PIN, '--json'), run(home, 'inbox', '--json'), run(home, 'read', PIN, '--json')])
    for (const i of [0, 2]) assert.deepStrictEqual(JSON.parse(results[i].out).map(m => m.content), ['mine', 'to my pin'])
    assert.strictEqual(JSON.parse(results[1].out)[0].messageCount, 2)
    assert.deepStrictEqual(read(path.join(home, 'contact-messages', 'ann', 'log.jsonl')).map(m => m.content), ['from ann', 'mine'])
    assert.deepStrictEqual(fs.readdirSync(home).filter(f => /lock|tmp/.test(f)), [])
    // The read-only report still understands the folders.
    const report = JSON.parse((await run(home, 'migrate', 'preflight', '--json')).out)
    assert.strictEqual(report.messageRecords, 4)
    assert.ok(!report.blockingIssues.includes('orphan-topic-directory'))
  })

  await test('send: first device pinned; another one gets nothing, exit 1, nothing queued', async () => {
    const home = path.join(root, 'send')
    fs.mkdirSync(home)
    await run(home, 'init')
    const number = '0x0-555-0000-0011'
    const topic = channelSecret(number, PIN)
    let real = await device(topic)
    const first = await run(home, 'send', number, PIN, 'one')
    assert.strictEqual(first.code, 0, first.out)
    await waitFor(() => real.texts().length === 1, 'the first message')
    await real.close()

    const impostor = await device(topic)
    const refused = await run(home, 'send', number, PIN, 'secret')
    assert.strictEqual(refused.code, 1)
    assert.match(refused.out, /not sent: their device changed/)
    assert.ok(impostor.opened >= 1, 'it did connect')
    assert.deepStrictEqual(afterProof(impostor.frames), [])
    assert.deepStrictEqual(read(path.join(home, 'queue.jsonl')), [])

    real = await device(topic, real.keyPair)
    const second = await run(home, 'send', number, PIN, 'two')
    assert.strictEqual(second.code, 0, second.out)
    await waitFor(() => real.texts().length === 1, 'the second message')
    assert.deepStrictEqual(real.texts(), ['two'])
    assert.deepStrictEqual(afterProof(impostor.frames), [])
    await real.close()

    const piped = start(home, 'pipe', number, PIN)
    piped.child.stdin.write(JSON.stringify({ type: 'message', content: 'secret' }) + '\n')
    await piped.done
    assert.strictEqual(piped.code, 1)
    const lines = piped.out.trim().split('\n').map(l => JSON.parse(l))
    assert.strictEqual(lines.at(-1).code, 'PEER_CHANGED')
    assert.ok(!lines.some(l => l.type === 'connected' || l.type === 'message'))

    const chat = start(home, 'chat', number, PIN)
    await chat.done
    assert.strictEqual(chat.code, 1)
    assert.match(chat.out, /not connected: their device changed/)
    assert.doesNotMatch(chat.out, /hello from the device/)
    assert.deepStrictEqual(afterProof(impostor.frames), [])
    await impostor.close()
  })

  await test('MCP: what was queued goes to the known device, not to another one on the same address', async () => {
    const number = '0x0-555-0000-0012'
    const topic = channelSecret(number, PIN)
    const to = `https://0x0.contact/a#${number}/${PIN}`
    let agent = await startAgent('trust', { env })
    let real = await device(topic)
    assert.strictEqual((await agent.call('send_message', { to, content: 'one', wait_seconds: 20 })).status, 'delivered')
    await real.close()
    await sleep(1000)
    assert.strictEqual((await agent.call('send_message', { to, content: 'queued secret', wait_seconds: 0 })).status, 'queued')
    await agent.stop({ keepHome: true })

    const impostor = await device(topic)
    real = await device(topic, real.keyPair)
    agent = await startAgent('trust', { home: agent.home, env })
    cleanup.push(() => agent.stop())
    await waitFor(() => real.texts().length > 0, 'the queued message')
    await waitFor(() => impostor.opened > 0, 'the other device to connect')
    await sleep(1000)
    assert.deepStrictEqual(real.texts(), ['queued secret'])
    assert.deepStrictEqual(impostor.texts(), [])
    // Someone with the same PIN but another number has a chat of their own.
    const other = await agent.call('read_messages', { to: `https://0x0.contact/a#0x0-555-0000-0013/${PIN}` })
    assert.deepStrictEqual(other.messages, [])
    const mine = await agent.call('read_messages', { pin: PIN })
    assert.deepStrictEqual(mine.messages, [])
  })

  if (monorepo) await test('the worklet and CLI share the same contact-history module', () => {
    assert.strictEqual(
      fs.readFileSync(path.join(here, '../src/core/contact-history.js'), 'utf8'),
      fs.readFileSync(path.join(here, '../../mobile/android/worklet/core/contact-history.js'), 'utf8'))
  })
} finally {
  for (const fn of cleanup.reverse()) await Promise.resolve().then(fn).catch(() => {})
  await testnet.destroy()
  fs.rmSync(root, { recursive: true, force: true })
}

console.log(`\nPeer trust: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
