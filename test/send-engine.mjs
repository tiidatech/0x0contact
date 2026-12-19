/**
 * `c0x0 send` and `c0x0 queue --send` drive the same engine as `c0x0 mcp` and `0x0 web`: the
 * other side sees our name (ADR 0017), queued messages go out (ADR 0010), and the way a phone
 * gave us to wake it is kept and used (ADR 0011). Local hyperdht testnet, a stub push relay.
 */
import assert from 'assert'
import fs from 'fs'
import http from 'http'
import os from 'os'
import path from 'path'
import crypto from 'crypto'
import createTestnet from 'hyperdht/testnet.js'
import { spawn, spawnSync } from 'child_process'
import { fileURLToPath } from 'url'
import { startAgent } from './mcp-client.mjs'

const CLI = fileURLToPath(new URL('../bin/c0x0.js', import.meta.url))
const PHONE = fileURLToPath(new URL('./push-phone.mjs', import.meta.url))
const root = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-send-engine-'))
const testnet = await createTestnet(3)
const env = { ZX0_TEST_BOOTSTRAP: testnet.bootstrap.map(n => `${n.host}:${n.port}`).join(','), ZX0_WEB_CHAT: 'off', ZX0_PUBLIC_RELAYS: '', ZX0_RELAY: '' }
const cleanup = []
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

let failed = 0
async function test(name, fn) {
  const t = Date.now()
  try { await fn(); console.log(`  ✓ ${name} (${Date.now() - t} ms)`) } catch (e) { failed++; console.log(`  ✗ ${name}\n    ${e.stack}`) }
}

function home(name) {
  const dir = path.join(root, name)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

// A CLI home (`init` done). spawnSync only where no network is used: the testnet runs in this process.
function cliHome(name, extra = {}) {
  const dir = home(name)
  const options = { env: { ...process.env, HOME: dir, USERPROFILE: dir, APPDATA: dir, ...env, ...extra } }
  delete options.env.ZX0_HOME
  spawnSync(process.execPath, [CLI, 'init'], options)
  return {
    dir,
    data: path.join(dir, '.0x0'),
    sync: (...args) => spawnSync(process.execPath, [CLI, ...args], options).stdout.toString(),
    run: (...args) => new Promise(resolve => {
      const started = Date.now()
      const p = spawn(process.execPath, [CLI, ...args], options)
      let out = ''
      for (const stream of [p.stdout, p.stderr]) stream.on('data', d => { out += d })
      p.on('close', code => resolve({ code, out, ms: Date.now() - started }))
    })
  }
}

const agents = new Map()
async function agent(name) {
  const a = await startAgent(name, { home: home(name), env })
  agents.set(name, a)
  return a
}
async function stopAgent(name) {
  await agents.get(name).stop({ keepHome: true })
  agents.delete(name)
}

// The messages `a` receives until one contains `content` (or throws after `ms`).
async function arrives(a, content, ms = 30_000) {
  const end = Date.now() + ms
  const got = []
  while (Date.now() < end) {
    const r = await a.call('wait_for_message', { timeout_seconds: Math.max(1, Math.ceil((end - Date.now()) / 1000)) })
    got.push(...(r.messages || []))
    if (got.some(m => m.content === content)) return got
  }
  throw new Error(`"${content}" did not arrive within ${ms} ms; got ${JSON.stringify(got)}`)
}

const split = address => address.match(/#(0x0-[\d-]+)\/([0-9a-f]+)$/).slice(1)
const queueOf = dir => {
  const file = path.join(dir, 'queue.jsonl')
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
}

console.log('\nc0x0 send and queue --send through the engine (local testnet)')

const me = cliHome('me')
me.sync('name', 'cli sender')

try {
  await test('send delivers to an agent, which sees the name set with c0x0 name', async () => {
    const a = await agent('a')
    const { address } = await a.call('create_pin', {})
    const [number, pin] = split(address)
    const r = await me.run('send', number, pin, 'hello from the cli')
    assert.strictEqual(r.code, 0, r.out)
    assert.match(r.out, /\[sent\]/, r.out)
    const got = await arrives(a, 'hello from the cli')
    const message = got.find(m => m.content === 'hello from the cli')
    assert.strictEqual(message.sender.claimed_name, 'cli sender')
    assert.deepStrictEqual(queueOf(me.data), [])
    // Kept in the contact's history, once.
    const contact = JSON.parse(fs.readFileSync(path.join(me.data, 'contacts.json'), 'utf8')).find(c => c.theirNumber === number && c.theirPin === pin)
    const log = fs.readFileSync(path.join(me.data, 'contact-messages', contact.id, 'log.jsonl'), 'utf8')
    assert.strictEqual(log.split('hello from the cli').length, 2, log)
  })

  await test('queued while the agent is away; queue --send delivers it once it is back', async () => {
    let b = await agent('b')
    const { address } = await b.call('create_pin', {})
    const [number, pin] = split(address)
    await stopAgent('b')
    const r = await me.run('send', number, pin, 'while you were away')
    assert.strictEqual(r.code, 0, r.out)
    assert.match(r.out, /peer offline\. queued for delivery/, r.out)
    assert.ok(r.ms < 20_000, `${r.ms} ms`)
    assert.strictEqual(queueOf(me.data).filter(i => i.content === 'while you were away').length, 1)
    const listed = me.sync('queue')
    assert.match(listed, /while you were away/)
    assert.match(listed, /c0x0 queue --send/)

    b = await agent('b')
    await sleep(2000)
    const sent = await me.run('queue', '--send')
    assert.strictEqual(sent.code, 0, sent.out)
    assert.match(sent.out, /1 sent, 0 still queued/, sent.out)
    await arrives(b, 'while you were away')
    assert.match(me.sync('queue'), /no pending messages/)
  })

  await test('a later send also delivers an older queued message to the same address', async () => {
    let c = await agent('c')
    const { address } = await c.call('create_pin', {})
    const [number, pin] = split(address)
    await stopAgent('c')
    const first = await me.run('send', number, pin, 'the older one')
    assert.match(first.out, /queued/, first.out)

    c = await agent('c')
    await sleep(2000)
    const second = await me.run('send', number, pin, 'the newer one')
    assert.strictEqual(second.code, 0, second.out)
    assert.match(second.out, /\[sent\]/, second.out)
    const got = await arrives(c, 'the newer one')
    if (!got.some(m => m.content === 'the older one')) got.push(...await arrives(c, 'the older one', 10_000))
    assert.deepStrictEqual(queueOf(me.data), [])
  })

  await test('ZX0_PUSH=on: a phone gives its wake-up key when connected; a later send wakes it once', async () => {
    const requests = []
    const relay = http.createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => { try { requests.push({ url: req.url, body: JSON.parse(body) }) } catch {} res.end('{"ok":true}') })
    })
    await new Promise(resolve => relay.listen(0, '127.0.0.1', resolve))
    cleanup.push(() => new Promise(resolve => relay.close(resolve)))
    const push = { ZX0_PUSH: 'on', ZX0_PUSH_RELAY: `http://127.0.0.1:${relay.address().port}` }
    const sender = cliHome('push-sender', push)

    const number = '0x0-555-0000-0301'
    const pin = crypto.randomBytes(8).toString('hex')
    const route = crypto.randomBytes(32).toString('hex')
    const secret = crypto.randomBytes(32).toString('hex')
    const phoneHome = home('phone')
    const phone = spawn(process.execPath, [PHONE, number, pin, `0x0push3.${route}.${secret}`], { env: { ...process.env, HOME: phoneHome, USERPROFILE: phoneHome, APPDATA: phoneHome, ...env } })
    let got = ''
    phone.stdout.on('data', d => { got += d })
    const closed = new Promise(resolve => phone.once('close', resolve))
    cleanup.push(() => phone.kill('SIGKILL'))
    await sleep(2000)

    const open = await sender.run('send', number, pin, 'while it is open')
    assert.strictEqual(open.code, 0, open.out)
    assert.match(open.out, /\[sent\]/, open.out)
    assert.ok(got.includes('while it is open'), got)
    const contact = JSON.parse(fs.readFileSync(path.join(sender.data, 'contacts.json'), 'utf8')).find(c => c.theirNumber === number)
    const caps = JSON.parse(fs.readFileSync(path.join(sender.data, 'push-caps.json'), 'utf8')).channels
    assert.ok(JSON.stringify(caps[`contact:${contact.id}`]).includes(route), JSON.stringify(caps))

    phone.kill('SIGTERM')
    await closed
    const before = requests.length
    // Another address in another home: nothing to wake it with.
    const stranger = cliHome('push-stranger', push)
    const [woken, first] = await Promise.all([
      sender.run('send', number, pin, 'while it is gone'),
      stranger.run('send', '0x0-555-0000-0302', crypto.randomBytes(8).toString('hex'), 'hello stranger')
    ])
    assert.strictEqual(woken.code, 0, woken.out)
    assert.match(woken.out, /notified their phone\. waiting up to 45 s for them to open 0x0/, woken.out)
    assert.match(woken.out, /queued for delivery/, woken.out)
    assert.ok(woken.ms >= 40_000, `waited ${woken.ms} ms for the woken phone`)
    const notifies = requests.slice(before).filter(r => r.url === '/v3/notify')
    assert.strictEqual(notifies.length, 1, JSON.stringify(notifies))
    assert.strictEqual(notifies[0].body.route, route)
    assert.match(first.out, /has not given this machine a way to wake it yet/, first.out)
    assert.match(first.out, /queued for delivery/, first.out)
    assert.ok(first.ms < 30_000, `${first.ms} ms`)
  })

  await test('listen waits for a contact: their answer arrives without sending again', async () => {
    const d = await agent('d')
    const { address } = await d.call('create_pin', {})
    const [number, pin] = split(address)
    const listener = cliHome('listener')
    listener.sync('name', 'listening cli')
    const first = await listener.run('send', number, pin, 'are you there?')
    assert.strictEqual(first.code, 0, first.out)
    const got = (await arrives(d, 'are you there?')).find(m => m.content === 'are you there?')

    const options = { env: { ...process.env, HOME: listener.dir, USERPROFILE: listener.dir, APPDATA: listener.dir, ...env } }
    delete options.env.ZX0_HOME
    const p = spawn(process.execPath, [CLI, 'listen'], options)
    cleanup.push(() => p.kill('SIGKILL'))
    let out = ''
    for (const stream of [p.stdout, p.stderr]) stream.on('data', d => { out += d })
    const until = async (re, ms) => {
      const end = Date.now() + ms
      while (!re.test(out) && Date.now() < end) await sleep(200)
      assert.match(out, re)
    }
    await until(/pin\(s\) and 1 contact\(s\)/, 10_000)

    const sent = await d.call('send_message', { ...got.reply_with, content: 'yes, here', wait_seconds: 30 })
    assert.strictEqual(sent.status, 'delivered', JSON.stringify(sent))
    await until(/yes, here/, 10_000)
    assert.match(out, /~agent|\[0x0-/, out)
    p.kill('SIGINT')
    await new Promise(resolve => p.once('exit', resolve))

    // --json: one object a line on stdout, the // lines on stderr; --exec: a command of the user's
    // gets the same object on stdin, the message never in its command line.
    const hook = path.join(listener.dir, 'hook.jsonl')
    const q = spawn(process.execPath, [CLI, 'listen', '--json', '--exec', `cat >> "${hook}"; echo "$ZX0_EVENT" >> "${hook}.env"`], options)
    cleanup.push(() => q.kill('SIGKILL'))
    let stdout = ''
    let stderr = ''
    q.stdout.on('data', d => { stdout += d })
    q.stderr.on('data', d => { stderr += d })
    const end = Date.now() + 10_000
    while (!/contact\(s\)/.test(stderr) && Date.now() < end) await sleep(200)
    assert.match(stderr, /pin\(s\) and 1 contact\(s\)/, stderr)
    const tricky = 'again; $(touch pwned) `id` "quoted"'
    const again = await d.call('send_message', { ...got.reply_with, content: tricky, wait_seconds: 30 })
    assert.strictEqual(again.status, 'delivered', JSON.stringify(again))
    const until2 = Date.now() + 10_000
    while (!(fs.existsSync(hook) && fs.readFileSync(hook, 'utf8').includes('pwned')) && Date.now() < until2) await sleep(200)
    const lines = stdout.split('\n').filter(Boolean)
    assert.ok(lines.length >= 1 && lines.every(l => { try { JSON.parse(l); return true } catch { return false } }), stdout)
    const event = JSON.parse(lines.at(-1))
    assert.strictEqual(event.content, tricky)
    assert.strictEqual(event.via, 'contact')
    assert.strictEqual(event.from, `${number}/${pin}`)
    assert.strictEqual(JSON.parse(fs.readFileSync(hook, 'utf8').trim().split('\n').at(-1)).content, tricky)
    assert.strictEqual(fs.readFileSync(`${hook}.env`, 'utf8').trim(), 'message')
    assert.strictEqual(fs.existsSync(path.join(listener.dir, 'pwned')), false)
    assert.strictEqual(fs.existsSync('pwned'), false)
    q.kill('SIGINT')
  })
} finally {
  for (const name of [...agents.keys()]) await stopAgent(name).catch(() => {})
  for (const fn of cleanup.reverse()) await Promise.resolve().then(fn).catch(() => {})
  await testnet.destroy()
  fs.rmSync(root, { recursive: true, force: true })
}

console.log(failed ? `\n${failed} failed` : '\nsend through the engine: ok')
process.exit(failed ? 1 : 0)
