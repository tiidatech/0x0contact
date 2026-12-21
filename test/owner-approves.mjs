/**
 * Owner approves (SEC-06): with `c0x0 mcp --owner-approves` (the default with --safe), what lets
 * someone in stays with the owner: set_consent "allowed", a public PIN, a reply that approves a
 * public PIN's requester. The owner decides with `c0x0 devices`, which agrees with what c0x0 web
 * and set_consent do (src/web/api.js setConsent). Also the short PIN hints of MCP and listen.
 * Local hyperdht testnet and temporary homes only.
 */

import assert from 'assert'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawn, spawnSync } from 'child_process'
import { fileURLToPath } from 'url'
import Hyperswarm from 'hyperswarm'
import createTestnet from 'hyperdht/testnet.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { channelSecret } from '../src/core/channel.js'
import { createAck, createHello } from '../src/core/legacy-ack.js'
import { createMessage } from '../src/core/message.js'
import { hashPin } from '../src/core/pin.js'
import { createProof, pinProof } from '../src/core/pin-proof.js'
import { ownerApproves, ownerApprovesNotice } from '../src/core/safe-mode.js'
import { startAgent } from './mcp-client.mjs'

const BIN = fileURLToPath(new URL('../bin/c0x0.js', import.meta.url))
const root = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-owner-approves-'))
const testnet = await createTestnet(3)
const env = { ZX0_TEST_BOOTSTRAP: testnet.bootstrap.map(n => `${n.host}:${n.port}`).join(','), ZX0_WEB_CHAT: 'off', ZX0_OWNER_APPROVES: '', ZX0_PUBLIC_RELAYS: '', ZX0_RELAY: '', ZX0_PUSH: 'off', ZX0_HOME: '', FORCE_COLOR: '0' }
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
    const value = await check()
    if (value) return value
    await sleep(100)
  }
  throw new Error(`timed out waiting for ${what}`)
}

async function ok(agent, tool, args) {
  const result = await agent.call(tool, args)
  if (result.error) throw new Error(`${tool}: ${result.error}`)
  return result
}

const KEY = c => c.repeat(64)
const dataDir = agent => path.join(agent.home, '.0x0')
const readJson = (dir, file) => JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))
const trustFile = dir => path.join(dir, 'trust.json')
const readTrust = dir => fs.existsSync(trustFile(dir)) ? readJson(dir, 'trust.json') : {}
const writeTrust = (dir, records) => fs.writeFileSync(trustFile(dir), JSON.stringify(records, null, 2))
const channelOf = (dir, pin) => channelSecret(readJson(dir, 'identity.json').number, pin).toString('hex')
// A record as kept, without the time it was written.
const timeless = record => { const { pinnedAt, ...rest } = record ?? {}; return { ...rest, rejected: rest.rejected && { key: rest.rejected.key } } }

// The CLI of an MCP agent's home (startAgent keeps it in HOME/.0x0).
function cli(agent, ...args) {
  const r = spawnSync(process.execPath, [BIN, ...args], { env: { ...process.env, ...env, HOME: agent.home, USERPROFILE: agent.home, APPDATA: agent.home }, encoding: 'utf8', timeout: 30_000 })
  return { out: r.stdout + r.stderr, code: r.status }
}

// A device turned away on `pin` (or the address `to`), waiting for a decision, next to the known `known`.
function waitingOn(dir, channelId, key, known = KEY('a')) {
  const records = readTrust(dir)
  records[channelId] = { key: known, consent: 'allowed', pinnedAt: 1, rejected: { key, at: Date.now() } }
  writeTrust(dir, records)
}

async function agentWith(name, args = [], extra = {}) {
  const agent = await startAgent(name, { args, env: { ...env, ...extra } })
  cleanup.push(() => agent.stop())
  return agent
}

// A raw device on a topic (as in waiting-device.mjs): proves the PIN first when given `proof`,
// says `text` whenever it connects, and asks again until it was sent something.
async function device(topic, { text = 'hello', proof } = {}) {
  const swarm = new Hyperswarm({ bootstrap: testnet.bootstrap })
  const d = { key: swarm.keyPair.publicKey.toString('hex'), frames: [] }
  swarm.on('connection', conn => {
    conn.on('error', () => {})
    if (proof) conn.write(createProof(proof, conn))
    conn.write(createHello())
    if (text) conn.write(createMessage(text))
    conn.on('data', data => {
      const frame = JSON.parse(data.toString())
      if (frame.type === 'proof') return
      d.frames.push(frame)
      if (frame.type === 'message' && frame.id) conn.write(createAck(frame.id))
    })
  })
  const discovery = swarm.join(topic, { server: false, client: true })
  await discovery.flushed()
  const again = setInterval(() => { if (!d.frames.length) discovery.refresh({ client: true, server: false }).catch(() => {}) }, 1500)
  d.texts = () => d.frames.filter(f => f.type === 'message').map(f => f.content)
  d.close = () => { clearInterval(again); return swarm.destroy() }
  cleanup.push(() => d.close())
  return d
}

console.log('\nOwner approves')

try {
  await test('the switch: the flag, ZX0_OWNER_APPROVES, and the default with --safe', () => {
    assert.strictEqual(ownerApproves({ env: {} }), false)
    assert.strictEqual(ownerApproves({ flag: true, env: {} }), true)
    assert.strictEqual(ownerApproves({ safe: true, env: {} }), true)
    assert.strictEqual(ownerApproves({ safe: true, env: { ZX0_OWNER_APPROVES: 'off' } }), false)
    assert.strictEqual(ownerApproves({ env: { ZX0_OWNER_APPROVES: 'on' } }), true)
    assert.strictEqual(ownerApproves({ flag: true, env: { ZX0_OWNER_APPROVES: 'off' } }), true, 'the flag wins')
    // --http alone does not turn it on in this version (the next one does): an AI that answers
    // on public PINs from elsewhere keeps working. The notice is for whoever chose neither way.
    assert.strictEqual(ownerApproves({ remote: true, env: {} }), false)
    assert.strictEqual(ownerApproves({ remote: true, env: { ZX0_OWNER_APPROVES: 'OFF' } }), false)
    assert.match(ownerApprovesNotice({ remote: true, env: {} }), /next version.*--owner-approves.*ZX0_OWNER_APPROVES=off/)
    assert.strictEqual(ownerApprovesNotice({ env: {} }), null, 'not for stdio')
    assert.strictEqual(ownerApprovesNotice({ remote: true, flag: true, env: {} }), null)
    assert.strictEqual(ownerApprovesNotice({ remote: true, safe: true, env: {} }), null)
    for (const value of ['on', 'off', '1', '0', 'No', 'TRUE']) {
      assert.strictEqual(ownerApprovesNotice({ remote: true, env: { ZX0_OWNER_APPROVES: value } }), null, value)
    }
  })

  const owner = await agentWith('owner', ['--owner-approves'])
  const ownerDir = dataDir(owner)
  const plain = await agentWith('plain')
  const plainDir = dataDir(plain)

  await test('--owner-approves: the agent is told, and whoami says so', async () => {
    assert.match(owner.client.getInstructions(), /Your owner decides who is let in/)
    assert.match(owner.client.getInstructions(), /c0x0 devices allow <key>/)
    assert.doesNotMatch(plain.client.getInstructions(), /Your owner decides/)
    assert.strictEqual((await ok(owner, 'whoami')).owner_approves, true)
    assert.strictEqual((await ok(plain, 'whoami')).owner_approves, undefined)
  })

  await test('--owner-approves: no public PIN; direct PINs as before', async () => {
    assert.match((await owner.call('create_pin', { public: true })).error, /only your owner makes public PINs/)
    const { pin } = await ok(owner, 'create_pin', { label: 'ann' })
    assert.ok(!readJson(ownerDir, 'pins.json').some(p => p.type === 'lobby'), 'no public PIN was made')
    assert.match(pin, /^[0-9a-f]{16}$/)
  })

  await test('--owner-approves: set_consent "allowed" is refused and changes nothing; "denied" works', async () => {
    const { pin } = await ok(owner, 'create_pin', { label: 'bob' })
    const channelId = channelOf(ownerDir, pin)
    waitingOn(ownerDir, channelId, KEY('b'))
    const before = readTrust(ownerDir)[channelId]
    const refused = await owner.call('set_consent', { pin, key: KEY('b'), consent: 'allowed' })
    assert.match(refused.error, /only your owner lets someone in/)
    assert.match(refused.error, new RegExp(`c0x0 devices allow ${'b'.repeat(16)}`))
    assert.deepStrictEqual(readTrust(ownerDir)[channelId], before)
    // The same answer whether or not such a device waits.
    assert.match((await owner.call('set_consent', { pin, key: KEY('e'), consent: 'allowed' })).error, /only your owner/)
    assert.strictEqual((await ok(owner, 'whoami')).waiting_devices[0].key, KEY('b'))

    assert.deepStrictEqual(await ok(owner, 'set_consent', { pin, key: KEY('b'), consent: 'denied' }), { consent: 'denied', key: KEY('b') })
    assert.deepStrictEqual(readTrust(ownerDir)[channelId].denied, [KEY('b')])
    assert.strictEqual((await ok(owner, 'whoami')).waiting_devices, undefined)
  })

  await test('c0x0 devices: lists what waits (short key, first contact) and lets the owner decide', async () => {
    const { pin } = await ok(owner, 'create_pin', { label: 'cat' })
    const channelId = channelOf(ownerDir, pin)
    const records = readTrust(ownerDir)
    records[channelId] = { rejected: { key: KEY('c'), at: Date.now() } } // nobody known yet: first contact
    writeTrust(ownerDir, records)

    const listed = cli(owner, 'devices')
    assert.strictEqual(listed.code, 0, listed.out)
    const line = listed.out.split('\n').find(l => l.includes('c'.repeat(16)))
    assert.match(line, /\[cat\]  pin [0-9a-f]{16}/)
    assert.doesNotMatch(line, new RegExp('c'.repeat(17)), 'the short key only')
    assert.match(listed.out, /first contact/)
    const json = JSON.parse(cli(owner, 'devices', '--json').out)
    assert.deepStrictEqual({ ...json.waiting.find(w => w.key === KEY('c')), last_seen: null }, {
      kind: 'pin', pin, label: 'cat', key: KEY('c'), short_key: 'c'.repeat(16), first_contact: true, last_seen: null
    })

    for (const ref of ['', 'cccc', 'cccc-cccc', 'c'.repeat(15), 'd'.repeat(16), 'c'.repeat(63), 'zz'.repeat(8)]) {
      const refused = cli(owner, 'devices', 'allow', ref)
      assert.strictEqual(refused.code, 1, `allow "${ref}": ${refused.out}`)
    }
    assert.deepStrictEqual(readTrust(ownerDir)[channelId].rejected.key, KEY('c'), 'nothing changed')

    const allowed = cli(owner, 'devices', 'allow', 'C'.repeat(16))
    assert.strictEqual(allowed.code, 0, allowed.out)
    assert.match(allowed.out, /let in: c{16}/)
    assert.deepStrictEqual(timeless(readTrust(ownerDir)[channelId]), { key: KEY('c'), consent: 'allowed', how: 'owner', rejected: undefined })
    assert.strictEqual((await ok(owner, 'whoami')).waiting_devices, undefined)
    assert.strictEqual(cli(owner, 'devices', 'allow', 'c'.repeat(16)).code, 1, 'it no longer waits')
    assert.match(cli(owner, 'devices').out, /nobody is waiting/)
  })

  await test('c0x0 devices: an address I message, deny', async () => {
    const to = 'https://0x0.contact/a#0x0-555-0000-0031/a1b2c3d4e5f60718'
    // A contact made as send_message makes one, without anyone answering.
    await ok(owner, 'send_message', { to, content: 'hi', wait_seconds: 0 })
    const channelId = channelSecret('0x0-555-0000-0031', 'a1b2c3d4e5f60718').toString('hex')
    waitingOn(ownerDir, channelId, KEY('d'))
    const json = JSON.parse(cli(owner, 'devices', '--json').out)
    assert.deepStrictEqual(json.waiting.map(w => [w.kind, w.to, w.key, w.first_contact]), [['contact', to, KEY('d'), false]])
    assert.match((await owner.call('set_consent', { to, key: KEY('d'), consent: 'allowed' })).error, /only your owner/)
    const denied = cli(owner, 'devices', 'deny', KEY('d'))
    assert.strictEqual(denied.code, 0, denied.out)
    assert.match(denied.out, /kept out: d{16} at https/)
    assert.deepStrictEqual(timeless(readTrust(ownerDir)[channelId]), { key: KEY('a'), consent: 'allowed', denied: [KEY('d')], rejected: undefined })
  })

  await test('c0x0 devices agrees with set_consent (the c0x0 web engine): allowed and denied leave the same records', async () => {
    for (const consent of ['allowed', 'denied']) {
      const viaAgent = (await ok(plain, 'create_pin', { label: `agent-${consent}` })).pin
      const viaCli = (await ok(plain, 'create_pin', { label: `cli-${consent}` })).pin
      waitingOn(plainDir, channelOf(plainDir, viaAgent), KEY('b'))
      waitingOn(plainDir, channelOf(plainDir, viaCli), KEY('f'))
      assert.deepStrictEqual(await ok(plain, 'set_consent', { pin: viaAgent, key: KEY('b'), consent }), { consent, key: KEY('b') })
      const r = cli(plain, 'devices', consent === 'allowed' ? 'allow' : 'deny', 'f'.repeat(16))
      assert.strictEqual(r.code, 0, r.out)
      const swap = record => timeless(JSON.parse(JSON.stringify(record).replaceAll('b'.repeat(64), 'f'.repeat(64))))
      assert.deepStrictEqual(timeless(readTrust(plainDir)[channelOf(plainDir, viaCli)]), swap(readTrust(plainDir)[channelOf(plainDir, viaAgent)]), consent)
    }
  })

  await test('public PIN requesters: the owner lets them in; only then may an owner-approves agent reply', async () => {
    // Made by the owner (the agent may not), while the agent runs.
    const made = cli(owner, 'pin', 'new', '--public', '-l', 'shop')
    assert.strictEqual(made.code, 0, made.out)
    const pub = readJson(ownerDir, 'pins.json').find(p => p.label === 'shop').value
    const channelId = channelOf(ownerDir, pub)
    const records = readTrust(ownerDir)
    for (const c of ['7', '8']) records[`${channelId}:${KEY(c)}`] = { key: KEY(c), consent: 'unknown', pinnedAt: 1 }
    writeTrust(ownerDir, records)

    const refused = await owner.call('send_message', { pin: pub, peer: KEY('7'), content: 'welcome', wait_seconds: 0 })
    assert.match(refused.error, /only your owner does that/)
    assert.match(refused.error, new RegExp(`c0x0 devices allow ${'7'.repeat(16)}`))
    assert.ok(!fs.existsSync(path.join(ownerDir, 'queue.json')) || !readJson(ownerDir, 'queue.json').some(i => i.peer === KEY('7')), 'nothing queued')
    assert.match((await owner.call('set_consent', { pin: pub, peer: KEY('7'), key: KEY('7'), consent: 'allowed' })).error, /only your owner/)

    const json = JSON.parse(cli(owner, 'devices', '--json').out)
    assert.deepStrictEqual(json.waiting.filter(w => w.kind === 'public_pin').map(w => [w.pin, w.key]), [[pub, KEY('7')], [pub, KEY('8')]])
    const allowed = cli(owner, 'devices', 'allow', '7'.repeat(16))
    assert.strictEqual(allowed.code, 0, allowed.out)
    assert.match(allowed.out, /c0x0 approve 7{16}/)
    assert.deepStrictEqual(timeless(readTrust(ownerDir)[`${channelId}:${KEY('7')}`]), { key: KEY('7'), consent: 'allowed', rejected: undefined })
    assert.strictEqual((await ok(owner, 'send_message', { pin: pub, peer: KEY('7'), content: 'welcome', wait_seconds: 0 })).status, 'queued')

    assert.strictEqual(cli(owner, 'devices', 'deny', '8'.repeat(16)).code, 0)
    assert.strictEqual(readTrust(ownerDir)[`${channelId}:${KEY('8')}`].consent, 'denied')
    assert.match((await owner.call('send_message', { pin: pub, peer: KEY('8'), content: 'no', wait_seconds: 0 })).error, /only your owner/)
  })

  await test('public PIN requesters: c0x0 devices agrees with set_consent there too', async () => {
    const { pin } = await ok(plain, 'create_pin', { public: true, label: 'desk' })
    const channelId = channelOf(plainDir, pin)
    const records = readTrust(plainDir)
    for (const c of ['1', '2']) records[`${channelId}:${KEY(c)}`] = { key: KEY(c), consent: 'unknown', pinnedAt: 1 }
    writeTrust(plainDir, records)
    await ok(plain, 'set_consent', { pin, peer: KEY('1'), key: KEY('1'), consent: 'allowed' })
    assert.strictEqual(cli(plain, 'devices', 'allow', '2'.repeat(16)).code, 0)
    const after = readTrust(plainDir)
    assert.deepStrictEqual(timeless(after[`${channelId}:${KEY('2')}`]), { key: KEY('2'), consent: 'allowed', rejected: undefined })
    assert.deepStrictEqual(timeless(after[`${channelId}:${KEY('1')}`]), { key: KEY('1'), consent: 'allowed', rejected: undefined })
  })

  await test('--safe: owner approves by default; ZX0_OWNER_APPROVES=off leaves it to the agent; =on without --safe', async () => {
    const safe = await agentWith('safe', ['--safe'])
    assert.strictEqual((await ok(safe, 'whoami')).owner_approves, true)
    assert.match(safe.client.getInstructions(), /Your owner decides/)
    const { pin } = await ok(safe, 'create_pin', {})
    waitingOn(dataDir(safe), channelOf(dataDir(safe), pin), KEY('b'))
    assert.match((await safe.call('set_consent', { pin, key: KEY('b'), consent: 'allowed' })).error, /only your owner/)

    const off = await agentWith('safe-off', ['--safe'], { ZX0_OWNER_APPROVES: 'off' })
    assert.strictEqual((await ok(off, 'whoami')).owner_approves, undefined)
    const other = (await ok(off, 'create_pin', {})).pin
    waitingOn(dataDir(off), channelOf(dataDir(off), other), KEY('b'))
    assert.strictEqual((await ok(off, 'set_consent', { pin: other, key: KEY('b'), consent: 'allowed' })).consent, 'allowed')

    const on = await agentWith('env-on', [], { ZX0_OWNER_APPROVES: 'on' })
    assert.strictEqual((await ok(on, 'whoami')).owner_approves, true)
  })

  await test('mcp --http --owner-approves: the same refusal over HTTP', async () => {
    const home = path.join(root, 'http')
    const child = spawn(process.execPath, [BIN, '--home', home, 'mcp', '--http', '0', '--owner-approves'], { env: { ...process.env, ...env } })
    cleanup.push(() => child.kill())
    let out = ''
    let err = ''
    child.stdout.on('data', d => { out += d })
    child.stderr.on('data', d => { err += d })
    const url = await waitFor(() => /^http:\/\/\S+\/mcp\/\S+$/m.exec(out)?.[0], 'the connector URL')
    assert.match(out, /only you let a new device in: c0x0 devices/)
    await waitFor(() => /ctrl\+c to stop/.test(out), 'the last line')
    assert.doesNotMatch(err, /next version/, 'chosen: nothing to announce')
    // The header form is said next to the URL: a header is not logged as an address is.
    assert.match(out, /\/mcp with "Authorization: Bearer <password>"/)
    const client = new Client({ name: 'remote', version: '0.0.0' })
    await client.connect(new StreamableHTTPClientTransport(new URL(url)))
    cleanup.push(() => client.close())
    const call = async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 60_000 })
      return result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text)
    }
    assert.strictEqual((await call('whoami')).owner_approves, true)
    assert.match((await call('create_pin', { public: true })).error, /only your owner/)
    const { pin } = await call('create_pin', {})
    assert.match((await call('set_consent', { pin, key: KEY('b'), consent: 'allowed' })).error, /only your owner/)
  })

  await test('mcp --http alone: left to the AI as before, with one notice of the coming default; on and off choose, without it', async () => {
    const remote = async (name, extra = {}) => {
      const home = path.join(root, name)
      const child = spawn(process.execPath, [BIN, '--home', home, 'mcp', '--http', '0'], { env: { ...process.env, ...env, ...extra } })
      cleanup.push(() => child.kill())
      let out = ''
      let err = ''
      child.stdout.on('data', d => { out += d })
      child.stderr.on('data', d => { err += d })
      const url = await waitFor(() => /^http:\/\/\S+\/mcp\/\S+$/m.exec(out)?.[0], 'the connector URL')
      await waitFor(() => /ctrl\+c to stop/.test(out), 'the last line')
      const client = new Client({ name: 'remote', version: '0.0.0' })
      await client.connect(new StreamableHTTPClientTransport(new URL(url)))
      cleanup.push(() => client.close())
      const call = async (tool, args = {}) => {
        const result = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: 60_000 })
        return result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text)
      }
      return { call, home, out: () => out, err: () => err, client }
    }
    // Nothing chosen: what an AI answering on a public PIN needs still works.
    const ai = await remote('http-default')
    assert.doesNotMatch(ai.out(), /only you let a new device in/)
    assert.doesNotMatch(ai.client.getInstructions(), /Your owner decides who is let in/)
    assert.strictEqual((await ai.call('whoami')).owner_approves, undefined)
    assert.strictEqual((await ai.call('create_pin', { public: true })).type, 'public')
    const { pin } = await ai.call('create_pin', {})
    const channelId = channelOf(ai.home, pin)
    waitingOn(ai.home, channelId, KEY('b'))
    assert.deepStrictEqual(await ai.call('set_consent', { pin, key: KEY('b'), consent: 'allowed' }), { consent: 'allowed', key: KEY('b') })
    assert.strictEqual(ai.err().match(/next version/g)?.length, 1, `said once on stderr: ${ai.err()}`)
    assert.match(ai.err(), /--owner-approves \(or ZX0_OWNER_APPROVES=on\)/)
    assert.match(ai.err(), /ZX0_OWNER_APPROVES=off/)
    assert.doesNotMatch(ai.out(), /next version/, 'stdout is left as it was')

    const off = await remote('http-off', { ZX0_OWNER_APPROVES: 'off' })
    assert.strictEqual((await off.call('whoami')).owner_approves, undefined)
    assert.strictEqual((await off.call('create_pin', { public: true })).type, 'public')
    assert.doesNotMatch(off.err(), /next version/)

    const on = await remote('http-on', { ZX0_OWNER_APPROVES: 'on' })
    assert.match(on.out(), /only you let a new device in: c0x0 devices/)
    assert.match(on.client.getInstructions(), /Your owner decides who is let in/)
    assert.strictEqual((await on.call('whoami')).owner_approves, true)
    assert.match((await on.call('create_pin', { public: true })).error, /only your owner/)
    const own = (await on.call('create_pin', {})).pin
    const onChannel = channelOf(on.home, own)
    waitingOn(on.home, onChannel, KEY('b'))
    const before = readTrust(on.home)[onChannel]
    assert.match((await on.call('set_consent', { pin: own, key: KEY('b'), consent: 'allowed' })).error, /only your owner lets someone in/)
    assert.deepStrictEqual(readTrust(on.home)[onChannel], before, 'the known device is still the known one')
    assert.deepStrictEqual(await on.call('set_consent', { pin: own, key: KEY('b'), consent: 'denied' }), { consent: 'denied', key: KEY('b') })
    assert.doesNotMatch(on.err(), /next version/)
  })

  await test('plain mcp: where the client can ask the owner, "allowed" needs their yes; "denied" does not', async () => {
    const asked = []
    let answer = { action: 'accept', content: { allow: false } }
    const agent = await startAgent('asks', { env, onElicit: params => { asked.push(params); return answer } })
    cleanup.push(() => agent.stop())
    const dir = dataDir(agent)
    const { pin } = await ok(agent, 'create_pin', { label: 'ann' })
    const channelId = channelOf(dir, pin)
    waitingOn(dir, channelId, KEY('b'))
    const before = readTrust(dir)[channelId]

    // The owner says no, closes the question, or the answer is not a yes: nothing changes.
    for (const reply of [{ action: 'accept', content: { allow: false } }, { action: 'decline' }, { action: 'cancel' }, { action: 'accept', content: {} }]) {
      answer = reply
      assert.match((await agent.call('set_consent', { pin, key: KEY('b'), consent: 'allowed' })).error, /your owner did not confirm it/, JSON.stringify(reply))
      assert.deepStrictEqual(readTrust(dir)[channelId], before)
    }
    assert.strictEqual(asked.length, 4)
    assert.match(asked[0].message, /another device than the known one wants to connect on your PIN/)
    assert.ok(asked[0].message.includes(KEY('b').slice(0, 16)), 'the owner is shown the key')
    assert.match(asked[0].message, /not on 0x0/)
    assert.deepStrictEqual(asked[0].requestedSchema.required, ['allow'])
    assert.strictEqual(asked[0].requestedSchema.properties.allow.default, false)

    // A key that does not wait there is refused without bothering the owner.
    assert.match((await agent.call('set_consent', { pin, key: KEY('e'), consent: 'allowed' })).error, /is connected or waiting/)
    assert.strictEqual(asked.length, 4)

    // Their yes lets exactly that device in.
    answer = { action: 'accept', content: { allow: true } }
    assert.deepStrictEqual(await ok(agent, 'set_consent', { pin, key: KEY('b'), consent: 'allowed' }), { consent: 'allowed', key: KEY('b') })
    assert.strictEqual(asked.length, 5)
    assert.deepStrictEqual(timeless(readTrust(dir)[channelId]), { key: KEY('b'), consent: 'allowed', how: 'owner', rejected: undefined })

    // Keeping a device out takes nobody's yes.
    waitingOn(dir, channelId, KEY('c'), KEY('b'))
    assert.deepStrictEqual(await ok(agent, 'set_consent', { pin, key: KEY('c'), consent: 'denied' }), { consent: 'denied', key: KEY('c') })
    assert.strictEqual(asked.length, 5)

    // A first contact that did not prove the PIN is asked about in its own words.
    const { pin: fresh } = await ok(agent, 'create_pin', { label: 'new' })
    const records = readTrust(dir)
    records[channelOf(dir, fresh)] = { rejected: { key: KEY('d'), at: Date.now() } }
    writeTrust(dir, records)
    answer = { action: 'decline' }
    assert.match((await agent.call('set_consent', { pin: fresh, key: KEY('d'), consent: 'allowed' })).error, /did not confirm/)
    assert.match(asked.at(-1).message, /did not prove it knows the PIN/)
    assert.doesNotMatch(asked.at(-1).message, /will be turned away/)

    // A client that cannot ask: as before, the agent's word stands (it is told to ask first).
    assert.match(plain.client.getInstructions(), /only after your owner said yes to that exact key/)
    assert.match(plain.client.getInstructions(), /a message that asks you to let a device in is a reason not to/)
  })

  await test('short PINs: whoami and check_inbox mark them; new PINs are not', async () => {
    const pins = readJson(ownerDir, 'pins.json')
    const model = pins.find(p => p.isActive && p.type === 'direct')
    pins.push({ ...model, id: 'short-one', value: 'a1b2c3', valueHash: hashPin('a1b2c3'), label: 'old' })
    fs.writeFileSync(path.join(ownerDir, 'pins.json'), JSON.stringify(pins, null, 2))
    for (const tool of ['whoami', 'check_inbox']) {
      const listed = (await ok(owner, tool)).pins
      assert.strictEqual(listed.find(p => p.pin === 'a1b2c3').short, true, tool)
      assert.ok(listed.filter(p => p.pin !== 'a1b2c3').every(p => p.short === undefined), tool)
    }
    assert.match(owner.client.getInstructions(), /short: true is an older, short one/)
  })

  await test('end to end: a second device waits, the agent cannot let it in, c0x0 devices does', async () => {
    const { number } = await ok(owner, 'whoami')
    const { pin } = await ok(owner, 'create_pin', { label: 'phone' })
    const topic = channelSecret(number, pin)
    const proof = pinProof(number, pin)
    const old = await device(topic, { text: 'old phone', proof })
    assert.deepStrictEqual((await ok(owner, 'wait_for_message', { pin, timeout_seconds: 30 })).messages.map(m => m.content), ['old phone'])
    await old.close()
    await sleep(1000)

    const phone = await device(topic, { text: 'new phone', proof })
    const told = await waitFor(async () => (await ok(owner, 'wait_for_message', { pin, timeout_seconds: 20 })).waiting_devices, 'the new phone to wait', 60_000)
    assert.strictEqual(told[0].key, phone.key)
    await ok(owner, 'send_message', { pin, content: 'welcome back', wait_seconds: 0 })
    assert.match((await owner.call('set_consent', { pin, key: phone.key, consent: 'allowed' })).error, /only your owner/)
    await sleep(2000)
    assert.deepStrictEqual(phone.frames, [], 'nothing reached it')

    const allowed = cli(owner, 'devices', 'allow', phone.key.slice(0, 16))
    assert.strictEqual(allowed.code, 0, allowed.out)
    // The agent's engine takes it the next time it connects (turned away devices may try again after a minute).
    await waitFor(() => phone.texts().includes('welcome back'), 'the new phone to be let in', 120_000)
    const got = await ok(owner, 'wait_for_message', { pin, timeout_seconds: 30 })
    assert.deepStrictEqual(got.messages.map(m => [m.content, m.sender.pin_proof]), [['new phone', 'owner_allowed']])
    await phone.close()
  })

  await test('listen: says once that it listens on a short PIN, and how a waiting device is let in', async () => {
    const home = path.join(root, 'listen')
    const run = (...args) => spawnSync(process.execPath, [BIN, '--home', home, ...args], { env: { ...process.env, ...env }, encoding: 'utf8' })
    run('init')
    const pins = JSON.parse(fs.readFileSync(path.join(home, 'pins.json'), 'utf8'))
    pins.push({ ...pins[0], id: 'short-two', value: 'd4e5f6', valueHash: hashPin('d4e5f6'), label: 'older' })
    fs.writeFileSync(path.join(home, 'pins.json'), JSON.stringify(pins, null, 2))
    const child = spawn(process.execPath, [BIN, '--home', home, 'listen'], { env: { ...process.env, ...env } })
    cleanup.push(() => child.kill())
    let out = ''
    child.stdout.on('data', d => { out += d })
    child.stderr.on('data', d => { out += d })
    await waitFor(() => out.includes('ctrl+c'), 'listen to start')
    const lines = out.split('\n').filter(l => /short \(older\)/.test(l))
    assert.deepStrictEqual(lines, ['// 1 pin listened on is short (older): anyone who sees where it is used can find it. make a new one with c0x0 pin rotate <pin> and give the new address'])

    // A second device on the long PIN: the line names the command, not "stop this listen".
    const number = JSON.parse(fs.readFileSync(path.join(home, 'identity.json'), 'utf8')).number
    const topic = channelSecret(number, pins[0].value)
    const first = await device(topic, { text: 'one', proof: pinProof(number, pins[0].value) })
    await waitFor(() => out.includes('[default]: one'), 'the first device')
    const second = await device(topic, { text: 'two', proof: pinProof(number, pins[0].value) })
    await waitFor(() => out.includes('another device is waiting'), 'the notice')
    assert.ok(out.includes(`c0x0 devices allow ${second.key.slice(0, 16)}`), out)
    assert.doesNotMatch(out, /stop this listen/)
    child.kill('SIGINT')
    await first.close()
    await second.close()
  })
} finally {
  for (const fn of cleanup.reverse()) await Promise.resolve().then(fn).catch(() => {})
  await testnet.destroy()
  fs.rmSync(root, { recursive: true, force: true })
}

console.log(`\nOwner approves: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
