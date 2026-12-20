/**
 * Machine-readable output for scripts and agents: `c0x0 send --json` (one result object, what
 * arrived meanwhile as message objects before it, the // lines on stderr), `--redact` (addresses
 * as tags), `c0x0 queue --json` (no text, no addresses) and `queue --send --json`. Exit codes stay
 * what they were without --json. Local hyperdht testnet; a blocked network is a bootstrap that
 * never answers.
 */
import assert from 'assert'
import fs from 'fs'
import os from 'os'
import path from 'path'
import crypto from 'crypto'
import createTestnet from 'hyperdht/testnet.js'
import { spawn, spawnSync } from 'child_process'
import { fileURLToPath } from 'url'
import { startAgent } from './mcp-client.mjs'

const CLI = fileURLToPath(new URL('../bin/c0x0.js', import.meta.url))
const root = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-send-json-'))
const testnet = await createTestnet(3)
const env = { ZX0_TEST_BOOTSTRAP: testnet.bootstrap.map(n => `${n.host}:${n.port}`).join(','), ZX0_WEB_CHAT: 'off', ZX0_PUBLIC_RELAYS: '', ZX0_RELAY: '', ZX0_PUSH: 'off' }
const blocked = { ...env, ZX0_TEST_BOOTSTRAP: '127.0.0.1:9' }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const tag = text => crypto.createHash('sha256').update(text).digest('hex').slice(0, 8)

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

// A CLI home; `init` done unless asked not to. stdout and stderr apart, and the exit code.
function cliHome(name, extra = {}, { init = true } = {}) {
  const dir = home(name)
  const options = { env: { ...process.env, HOME: dir, USERPROFILE: dir, APPDATA: dir, ...extra } }
  delete options.env.ZX0_HOME
  if (init) spawnSync(process.execPath, [CLI, 'init'], options)
  const start = (...args) => {
    const proc = spawn(process.execPath, [CLI, ...args], options)
    const p = { proc, stdout: '', stderr: '' }
    proc.stdout.on('data', d => { p.stdout += d })
    proc.stderr.on('data', d => { p.stderr += d })
    p.exited = new Promise(resolve => proc.on('close', code => resolve({ code, stdout: p.stdout, stderr: p.stderr })))
    return p
  }
  return {
    dir,
    data: path.join(dir, '.0x0'),
    sync: (...args) => spawnSync(process.execPath, [CLI, ...args], options).stdout.toString(),
    start,
    run: (...args) => start(...args).exited
  }
}

// stdout of --json: one JSON object a line, nothing else.
function objects(stdout) {
  const lines = stdout.split('\n').filter(Boolean)
  return lines.map(line => {
    try { return JSON.parse(line) } catch { throw new Error(`not JSON on stdout: ${JSON.stringify(line)}\n${stdout}`) }
  })
}

// The result object: present once, and last.
function resultOf(r) {
  const all = objects(r.stdout)
  assert.ok(all.length >= 1, `nothing on stdout; stderr: ${r.stderr}`)
  assert.strictEqual(all.filter(o => o.type === 'result').length, 1, r.stdout)
  assert.strictEqual(all.at(-1).type, 'result', r.stdout)
  return all.at(-1)
}

async function until(check, what, ms = 20_000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await check()) return
    await sleep(100)
  }
  throw new Error(`timed out waiting for ${what}`)
}

const split = address => address.match(/#(0x0-[\d-]+)\/([0-9a-f]+)$/).slice(1)
const agents = []
async function agent(name) {
  const a = await startAgent(name, { home: home(name), env })
  agents.push(a)
  return a
}
async function arrives(a, content, ms = 30_000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const r = await a.call('wait_for_message', { timeout_seconds: Math.max(1, Math.ceil((end - Date.now()) / 1000)) })
    const m = (r.messages || []).find(m => m.content === content)
    if (m) return m
  }
  throw new Error(`"${content}" did not arrive`)
}

console.log('\nc0x0 send --json, --redact and queue --json (local testnet)')

const me = cliHome('me', env)
const myNumber = me.sync('whoami').match(/0x0-[\d-]+/)[0]

try {
  await test('send --json: delivered, one result object on stdout, the // lines on stderr', async () => {
    const a = await agent('a')
    const { address } = await a.call('create_pin', {})
    const [number, pin] = split(address)
    const r = await me.run('send', '--json', number, pin, 'json hello')
    assert.strictEqual(r.code, 0, r.stderr)
    const result = resultOf(r)
    assert.deepStrictEqual(Object.keys(result), ['type', 'status', 'to', 'id', 'woke', 'reason', 'received'])
    assert.strictEqual(result.status, 'delivered', JSON.stringify(result))
    assert.strictEqual(result.to, `${number}/${pin}`)
    assert.strictEqual(result.reason, null)
    assert.strictEqual(result.woke, false)
    assert.strictEqual(result.received, 0)
    assert.match(result.id, /^[0-9a-f-]{36}$/)
    assert.match(r.stderr, /\[sent\]/)
    assert.doesNotMatch(r.stdout, /\/\/|\x1b/)
    await arrives(a, 'json hello')
  })

  await test('send --json --redact: a reply waiting for us comes as a message object with tags, before the result', async () => {
    const b = await agent('b')
    const { address } = await b.call('create_pin', {})
    const [number, pin] = split(address)
    assert.strictEqual(resultOf(await me.run('send', '--json', address, 'first')).status, 'delivered')
    const first = await arrives(b, 'first')
    const queued = await b.call('send_message', { ...first.reply_with, content: 'a reply\non two lines', wait_seconds: 0 })
    assert.strictEqual(queued.status, 'queued', JSON.stringify(queued))
    const r = await me.run('send', '--json', '--redact', address, 'second')
    assert.strictEqual(r.code, 0, r.stderr)
    const all = objects(r.stdout)
    const result = resultOf(r)
    assert.strictEqual(result.status, 'delivered')
    assert.strictEqual(result.to, tag(`${number}/${pin}`))
    assert.strictEqual(result.received, 1, r.stdout)
    const message = all.find(o => o.type === 'message')
    assert.strictEqual(message.content, 'a reply\non two lines')
    assert.strictEqual(message.via, 'contact')
    assert.strictEqual(message.from, result.to)
    assert.ok(!r.stdout.includes(number) && !r.stdout.includes(pin), r.stdout)
  })

  let offline // the address of an agent that went away, and the tag of its queued message
  await test('send --json to someone away: queued, reason peer_offline, exit 0 as before', async () => {
    const c = await agent('c')
    const { address } = await c.call('create_pin', {})
    const [number, pin] = split(address)
    await c.stop({ keepHome: true })
    const r = await me.run('send', '--json', '--redact', number, pin, 'secret text while away')
    assert.strictEqual(r.code, 0, r.stderr)
    const result = resultOf(r)
    assert.strictEqual(result.status, 'queued', JSON.stringify(result))
    assert.strictEqual(result.reason, 'peer_offline')
    assert.match(r.stderr, /peer offline\. queued for delivery/)
    offline = { number, pin, id: result.id, tag: result.to }
  })

  await test('queue --json: what waits, without its text or address', async () => {
    const r = await me.run('queue', '--json')
    assert.strictEqual(r.code, 0, r.stderr)
    const list = JSON.parse(r.stdout)
    assert.ok(Array.isArray(list))
    const item = list.find(i => i.id === offline.id.slice(0, 8))
    assert.ok(item, r.stdout)
    assert.deepStrictEqual(Object.keys(item), ['id', 'to', 'tag', 'type', 'waiting_since', 'expires_at'])
    assert.strictEqual(item.type, 'contact')
    assert.strictEqual(item.tag, offline.tag)
    assert.strictEqual(item.to, null)
    const since = Date.parse(item.waiting_since)
    assert.ok(Date.now() - since < 60_000, item.waiting_since)
    assert.strictEqual(Date.parse(item.expires_at) - since, 72 * 3_600_000)
    assert.ok(!r.stdout.includes('secret text') && !r.stdout.includes(offline.number) && !r.stdout.includes(offline.pin), r.stdout)
    // A label given to the contact shows as `to`.
    const contact = JSON.parse(fs.readFileSync(path.join(me.data, 'contacts.json'), 'utf8')).find(c => c.theirNumber === offline.number)
    me.sync('contact', 'label', contact.id, 'away one')
    const labelled = JSON.parse((await me.run('queue', '--json')).stdout).find(i => i.id === item.id)
    assert.strictEqual(labelled.to, 'away one')
  })

  await test('queue --send --json: per address what keeps it, then sent once they are back', async () => {
    const r = await me.run('queue', '--send', '--json')
    assert.strictEqual(r.code, 0, r.stderr)
    const result = resultOf(r)
    assert.strictEqual(result.remaining, 1, r.stdout)
    assert.strictEqual(result.sent, 0)
    assert.strictEqual(result.stopped, false)
    assert.deepStrictEqual(result.addresses, [{ to: 'away one', tag: offline.tag, waiting: 1, reason: 'peer_offline' }])
    assert.ok(!r.stdout.includes(offline.number), r.stdout)

    const c = await startAgent('c', { home: path.join(root, 'c'), env })
    agents.push(c)
    await sleep(2000)
    const again = await me.run('queue', '--send', '--json')
    assert.strictEqual(again.code, 0, again.stderr)
    const done = resultOf(again)
    assert.deepStrictEqual([done.sent, done.remaining, done.addresses], [1, 0, []], again.stdout)
    await arrives(c, 'secret text while away')
    assert.deepStrictEqual(JSON.parse((await me.run('queue', '--json')).stdout), [])
    const empty = resultOf(await me.run('queue', '--send', '--json'))
    assert.deepStrictEqual(empty, { type: 'result', sent: 0, remaining: 0, stopped: false, addresses: [] })
  })

  await test('not sent: a reason code, exit 1, and still exactly one result', async () => {
    const cases = [
      [['send', '--json', `${myNumber}/0123456789abcdef`, 'me'], 'own_address'],
      [['send', '--json', '0x0-123-4567-8901/0123456789abcdef', '   '], 'empty'],
      [['send', '--json', '0x0-123-4567-8901/0123456789abcdef', 'x'.repeat(65_537)], 'too_long'],
      [['send', '--json', 'not-an-address', 'hello'], 'not_an_address']
    ]
    for (const [args, reason] of cases) {
      const r = await me.run(...args)
      assert.strictEqual(r.code, 1, `${reason}: ${r.stderr}`)
      const result = resultOf(r)
      assert.strictEqual(result.status, 'not_sent', reason)
      assert.strictEqual(result.reason, reason)
      assert.strictEqual(result.id, null)
      assert.match(r.stderr, /\/\//, reason)
    }
    const fresh = cliHome('fresh', env, { init: false })
    const r = await fresh.run('send', '--json', '--redact', '0x0-123-4567-8901/0123456789abcdef', 'hi')
    assert.strictEqual(r.code, 1)
    assert.deepStrictEqual(resultOf(r), { type: 'result', status: 'not_sent', to: tag('0x0-123-4567-8901/0123456789abcdef'), id: null, woke: false, reason: 'not_initialized', received: 0 })
  })

  await test('--redact without --json is refused (exit 1); queue --remove --json says what it took back', async () => {
    for (const args of [['send', '--redact', '0x0-123-4567-8901/0123456789abcdef', 'hi'], ['listen', '--redact']]) {
      const r = await me.run(...args)
      assert.strictEqual(r.code, 1, r.stdout)
      assert.match(r.stdout, /--redact goes with --json/)
    }
    const missing = await me.run('queue', '--remove', 'ffffffff', '--json')
    assert.strictEqual(missing.code, 1)
    assert.deepStrictEqual(JSON.parse(missing.stdout), { removed: 0 })
    assert.match(missing.stderr, /not queued/)
  })

  // A network that never answers: the reason says it is the network, not the other side.
  const cut = cliHome('cut', blocked)
  await test('send --json where nothing answers: queued, reason no_udp', async () => {
    const r = await cut.run('send', '--json', '0x0-123-4567-8901/0123456789abcdef', 'nowhere')
    assert.strictEqual(r.code, 0, r.stderr)
    const result = resultOf(r)
    assert.deepStrictEqual([result.status, result.reason], ['queued', 'no_udp'])
    assert.match(r.stderr, /no reply over UDP/)
    const q = resultOf(await cut.run('queue', '--send', '--json'))
    assert.deepStrictEqual(q.addresses.map(a => a.reason), ['no_udp'], JSON.stringify(q))
    const removed = await cut.run('queue', '--clear', '--json')
    assert.deepStrictEqual(JSON.parse(removed.stdout), { removed: 1 })
  })

  if (process.platform !== 'win32') {
    await test('send --json stopped by SIGTERM: queued, reason stopped, exit 143 as before', async () => {
      const p = cut.start('send', '--json', '0x0-123-4567-8902/0123456789abcdef', 'stop me')
      await sleep(2500)
      p.proc.kill('SIGTERM')
      const r = await p.exited
      assert.strictEqual(r.code, 143, r.stderr)
      const result = resultOf(r)
      assert.deepStrictEqual([result.status, result.reason], ['queued', 'stopped'])
      assert.match(r.stderr, /stopped\. it stays queued/)
      assert.ok(JSON.parse(cut.sync('queue', '--json')).some(i => i.id === result.id.slice(0, 8)))
    })
  }

  await test('listen --json --redact: the address and our PIN are tags; the text and what --exec gets are not changed', async () => {
    const pin = me.sync('pin', 'new').match(/pin\s+([0-9a-f]{16})/)[1]
    const hook = path.join(root, 'hook.jsonl')
    const listen = me.start('listen', '--json', '--redact', '--pin', pin, '--exec', `cat >> "${hook}"`)
    try {
      await until(() => /listening/.test(listen.stderr), 'listening')
      const d = await agent('d')
      const sent = await d.call('send_message', { to: `${myNumber}/${pin}`, content: 'to be logged', wait_seconds: 30 })
      assert.ok(['delivered', 'sent'].includes(sent.status), JSON.stringify(sent))
      await until(() => listen.stdout.includes('to be logged'), 'the message on stdout')
      const event = objects(listen.stdout).find(o => o.content === 'to be logged')
      assert.strictEqual(event.pin, tag(`pin:${pin}`))
      assert.ok(!listen.stdout.includes(pin), listen.stdout)
      await until(() => fs.existsSync(hook) && fs.readFileSync(hook, 'utf8').includes('to be logged'), '--exec')
      assert.strictEqual(JSON.parse(fs.readFileSync(hook, 'utf8').trim().split('\n').at(-1)).pin, pin)
    } finally {
      listen.proc.kill('SIGINT')
      await listen.exited
    }
  })
} finally {
  for (const a of agents) await a.stop().catch(() => {})
  await testnet.destroy()
  fs.rmSync(root, { recursive: true, force: true })
}

console.log(failed ? `\n${failed} failed` : '\nsend --json: ok')
process.exit(failed ? 1 : 0)
