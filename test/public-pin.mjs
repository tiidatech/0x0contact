/**
 * Public PINs and the commands that stay running (local hyperdht testnet):
 * - a visitor's listen, pipe or chat is never announced on someone else's address, so a newcomer
 *   never reaches another visitor and takes it for the owner, and two visitors never meet;
 * - approve keeps the requester on the public PIN (ADR 0013) and queues the reply until they
 *   connect; a running listen sends it;
 * - send reaches a public PIN while a listen of the same home is connected there;
 * - a running listen picks up PINs made after it started;
 * - a short-lived command on my own PIN (approve, pipe, chat) never takes the PIN's address away
 *   from a running receiver of the same home (listen, mcp or web): approve leaves delivery to it,
 *   pipe and chat there are refused; approve announces itself when the receiver is not on that PIN;
 * - someone removed (denied) is not let in again by approve, and `requests` says so.
 */
import assert from 'assert'
import fs from 'fs'
import os from 'os'
import path from 'path'
import crypto from 'crypto'
import DHT from 'hyperdht'
import createTestnet from 'hyperdht/testnet.js'
import { spawn, spawnSync } from 'child_process'
import { fileURLToPath } from 'url'
import WebSocket from 'ws'
import { startAgent } from './mcp-client.mjs'
import { channelSecret } from '../src/core/channel.js'

const CLI = fileURLToPath(new URL('../bin/c0x0.js', import.meta.url))
const root = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-public-pin-'))
const testnet = await createTestnet(3)
const env = { ZX0_TEST_BOOTSTRAP: testnet.bootstrap.map(n => `${n.host}:${n.port}`).join(','), ZX0_WEB_CHAT: 'off', ZX0_PUBLIC_RELAYS: '', ZX0_RELAY: '', ZX0_PUSH: 'off', FORCE_COLOR: '0' }
const procs = []
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

let failed = 0
async function test(name, fn) {
  const t = Date.now()
  try { await fn(); console.log(`  ✓ ${name} (${Date.now() - t} ms)`) } catch (e) { failed++; console.log(`  ✗ ${name}\n    ${e.stack}`) }
}

// A CLI home (`init` and a name done). spawnSync only where no network is used.
function cliHome(name) {
  const dir = path.join(root, name)
  fs.mkdirSync(dir, { recursive: true })
  const options = { env: { ...process.env, HOME: dir, USERPROFILE: dir, APPDATA: dir, ...env } }
  delete options.env.ZX0_HOME
  const sync = (...args) => spawnSync(process.execPath, [CLI, ...args], options).stdout.toString()
  sync('init')
  sync('name', name)
  const run = (...args) => new Promise(resolve => {
    const p = spawn(process.execPath, [CLI, ...args], options)
    let out = ''
    for (const stream of [p.stdout, p.stderr]) stream.on('data', d => { out += d })
    p.on('close', code => resolve({ code, out }))
  })
  // A command that keeps running: its output so far, until(re, ms), stop(). A last argument that
  // is an object is more environment for it.
  const start = (...args) => {
    const extra = typeof args.at(-1) === 'object' ? args.pop() : {}
    const p = spawn(process.execPath, [CLI, ...args], { ...options, env: { ...options.env, ...extra } })
    procs.push(p)
    const bg = { out: '', p }
    for (const stream of [p.stdout, p.stderr]) stream.on('data', d => { bg.out += d })
    const exited = new Promise(resolve => p.once('exit', resolve))
    bg.until = async (re, ms) => {
      const end = Date.now() + ms
      while (!re.test(bg.out) && Date.now() < end) await sleep(200)
      return re.test(bg.out)
    }
    bg.stop = async () => { p.kill('SIGINT'); await exited }
    return bg
  }
  // A command that reads stdin (pipe): its output, and its stdin to write to.
  const withInput = (...args) => {
    const p = spawn(process.execPath, [CLI, ...args], options)
    procs.push(p)
    const r = { out: '', p }
    p.stdout.on('data', d => { r.out += d })
    r.exited = new Promise(resolve => p.once('exit', code => resolve(code)))
    return r
  }
  return { dir, data: path.join(dir, '.0x0'), sync, run, start, withInput }
}

const read = (file, fallback) => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback
const addressOf = out => out.match(/address\s+https:\/\/0x0\.contact\/a#(0x0-[\d-]+)\/([0-9a-f]+)/).slice(1)
// Sends until it says [sent] (each try waits up to 10 s); the ms it took, or null after `ms`.
async function sendUntilSent(home, number, pin, text, ms) {
  const started = Date.now()
  while (Date.now() - started < ms) {
    const r = await home.run('send', number, pin, text)
    if (/\[sent\]/.test(r.out)) return Date.now() - started
    await sleep(1000)
  }
  return null
}
const keyOf = (home, name) => home.sync('requests').split('\n').find(l => l.includes(`~${name} `))?.trim().split('…')[0]

console.log('\npublic PINs, approve and running commands (local testnet)')

try {
  const owner = cliHome('owner')
  const bee = cliHome('bee')
  const dee = cliHome('dee')
  const [number, pin] = addressOf(owner.sync('pin', 'new', '--public', '--label', 'lobby'))
  let ownerListen = null
  let beeListen = null

  await test("a requester's running listen is not reachable on the owner's public PIN", async () => {
    ownerListen = owner.start('listen')
    assert.ok(await ownerListen.until(/listening on/, 10_000), ownerListen.out)
    const first = await bee.run('send', number, pin, 'bee request')
    assert.match(first.out, /\[sent\]/, first.out)
    beeListen = bee.start('listen')
    assert.ok(await beeListen.until(/pin\(s\) and 1 contact\(s\)/, 10_000), beeListen.out)
    await sleep(2000)
    await ownerListen.stop()

    // The owner is away: a newcomer finds nobody, and pins nobody as the owner.
    const newcomer = await dee.run('send', number, pin, 'dee while the owner is away')
    assert.strictEqual(newcomer.code, 0, newcomer.out)
    assert.match(newcomer.out, /peer offline\. queued/, newcomer.out)
    assert.deepStrictEqual(read(path.join(dee.data, 'trust.json'), {}), {})
  })

  await test('approve: the requester stays on the public PIN; a running listen sends the reply', async () => {
    ownerListen = owner.start('listen')
    assert.ok(await ownerListen.until(/listening on/, 10_000), ownerListen.out)
    // Bee's listen looks for the owner again (every 30 s at most).
    const beeKey = keyOf(owner, 'bee')
    assert.ok(beeKey, owner.sync('requests'))
    const pinsBefore = read(path.join(owner.data, 'pins.json'), []).length
    const approved = await owner.run('approve', beeKey, 'welcome bee')
    assert.strictEqual(approved.code, 0, approved.out)
    assert.match(approved.out, /approved:/, approved.out)
    assert.match(approved.out, /\[sent\]|queued for delivery/, approved.out)
    assert.ok(await beeListen.until(/welcome bee/, 45_000), beeListen.out)
    assert.strictEqual(read(path.join(owner.data, 'pins.json'), []).length, pinsBefore, 'no other PIN is made')
    assert.match(bee.sync('contact', 'list'), new RegExp(`${number}/${pin}`))
    assert.match(owner.sync('requests'), /replied/)
    assert.doesNotMatch(owner.sync('queue'), /welcome bee/)
  })

  await test('send to a public PIN while a listen of the same home is connected there', async () => {
    const r = await bee.run('send', number, pin, 'bee again, with listen running')
    assert.strictEqual(r.code, 0, r.out)
    assert.match(r.out, /\[sent\]/, r.out)
    assert.ok(await ownerListen.until(/bee again, with listen running/, 10_000), ownerListen.out)
    assert.doesNotMatch(bee.sync('queue'), /bee again/)
  })

  await test('approve while the requester is away: queued, sent by listen when they connect', async () => {
    // Dee's queued message reaches the owner once Dee's listen finds them.
    const deeListen = dee.start('listen')
    assert.ok(await ownerListen.until(/dee while the owner is away/, 45_000), ownerListen.out)
    await deeListen.stop()
    const deeKey = keyOf(owner, 'dee')
    assert.ok(deeKey, owner.sync('requests'))
    const approved = await owner.run('approve', deeKey, 'hello dee')
    assert.strictEqual(approved.code, 0, approved.out)
    assert.match(approved.out, /queued for delivery/, approved.out)
    assert.match(owner.sync('queue'), /hello dee/)
    const again = dee.start('listen')
    assert.ok(await again.until(/hello dee/, 45_000), again.out)
    await sleep(500)
    assert.doesNotMatch(owner.sync('queue'), /hello dee/)
    await again.stop()
  })

  await test('a running listen picks up a PIN made after it started', async () => {
    const [, fresh] = addressOf(owner.sync('pin', 'new', '--label', 'fresh'))
    assert.ok(await ownerListen.until(new RegExp(`listening on \\[fresh\\] ${fresh}`), 40_000), ownerListen.out)
    const r = await dee.run('send', number, fresh, 'to the fresh pin')
    assert.match(r.out, /\[sent\]/, r.out)
    assert.ok(await ownerListen.until(/to the fresh pin/, 10_000), ownerListen.out)
  })

  await ownerListen?.stop()
  await beeListen?.stop()

  // A requester writes; `approve` runs in a terminal while `receiver` (mcp or web) holds the PIN;
  // then new requesters must still reach the receiver, and a pipe / chat on the PIN is refused.
  async function approveBesideReceiver(kind, receiverHas) {
    const visitor = cliHome(`${kind}-visitor`)
    const later = cliHome(`${kind}-later`)
    const first = await visitor.run('send', number, pin, `${kind}: request`)
    assert.match(first.out, /\[sent\]/, first.out)
    assert.ok(await receiverHas(`${kind}: request`), `${kind} got the request`)
    const key = keyOf(owner, `${kind}-visitor`)
    assert.ok(key, owner.sync('requests'))
    const approved = await owner.run('approve', key, `${kind}: approved`)
    assert.strictEqual(approved.code, 0, approved.out)
    assert.match(approved.out, new RegExp(`\\[sent\\]|the c0x0 ${kind} running here sends it`), approved.out)

    // A pipe and a chat on the same PIN would take the address away when they end: refused.
    const pipe = owner.withInput('pipe', number, pin)
    assert.strictEqual(await pipe.exited, 1)
    const refused = JSON.parse(pipe.out.trim())
    assert.strictEqual(refused.code, 'RECEIVER_RUNNING', pipe.out)
    assert.match(refused.message, new RegExp(`c0x0 ${kind} receives for this home`))
    const chat = await owner.run('chat', number, pin)
    assert.strictEqual(chat.code, 1, chat.out)
    assert.match(chat.out, new RegExp(`// another c0x0 ${kind} receives for this home`), chat.out)

    for (const n of [1, 2]) {
      const r = await later.run('send', number, pin, `${kind}: later ${n}`)
      assert.match(r.out, /\[sent\]/, `${kind} still reachable after approve, pipe and chat: ${r.out}`)
      assert.ok(await receiverHas(`${kind}: later ${n}`), `${kind} got later ${n}`)
    }
  }

  await test('approve, pipe and chat beside a running c0x0 mcp leave the PIN to it', async () => {
    const agent = await startAgent('owner', { home: owner.dir, env })
    try {
      const got = []
      const has = async (text) => {
        for (let i = 0; i < 40 && !got.includes(text); i++) {
          got.push(...(await agent.call('check_inbox')).messages.map(m => m.content))
          if (!got.includes(text)) await sleep(500)
        }
        return got.includes(text)
      }
      await sleep(2000) // the PIN announced
      await approveBesideReceiver('mcp', has)
    } finally {
      await agent.stop({ keepHome: true })
    }
  })

  await test('approve, pipe and chat beside a running c0x0 web leave the PIN to it; a removed requester stays removed', async () => {
    const web = owner.start('web', '--no-open', '--port', '0')
    assert.ok(await web.until(/#session=/, 15_000), web.out)
    const [, port, token] = web.out.match(/http:\/\/127\.0\.0\.1:(\d+)\/#session=([A-Za-z0-9_-]+)/)
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, ['0x0-v1', `0x0-session.${token}`], { origin: `http://127.0.0.1:${port}` })
    const got = []
    ws.on('message', raw => { const m = JSON.parse(raw); if (m.event === 'lobby.message') got.push(m.data.content) })
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
    try {
      const has = async (text) => {
        for (let i = 0; i < 40 && !got.includes(text); i++) await sleep(500)
        return got.includes(text)
      }
      await sleep(2000)
      await approveBesideReceiver('web', has)

      // Removed in the page while away: approve does not let them in again.
      const pinId = read(path.join(owner.data, 'pins.json'), []).find(p => p.value === pin).id
      const key = keyOf(owner, 'web-later')
      const full = read(path.join(owner.data, 'trust.json'), {})
      const fullKey = Object.values(full).map(r => r.key).find(k => k?.startsWith(key))
      ws.send(JSON.stringify({ cmd: 'peer.consent', pinId, pubKeyHex: fullKey, expectedKey: fullKey, consent: 'denied' }))
      for (let i = 0; i < 20 && !/removed/.test(owner.sync('requests')); i++) await sleep(250)
      assert.match(owner.sync('requests').split('\n').find(l => l.includes(key)), /removed/)
      const approved = await owner.run('approve', key, 'let back in?')
      assert.strictEqual(approved.code, 1, approved.out)
      assert.match(approved.out, /not sent: .* was removed/, approved.out)
      assert.doesNotMatch(owner.sync('queue'), /let back in/)
    } finally {
      ws.close()
      await web.stop()
    }
  })

  await test('approve announces itself when the running listen is on another PIN only', async () => {
    const [, other] = addressOf(owner.sync('pin', 'new', '--label', 'other'))
    const only = owner.start('listen', '--pin', other)
    assert.ok(await only.until(/listening on/, 10_000), only.out)
    try {
      const key = keyOf(owner, 'mcp-later')
      assert.ok(key, owner.sync('requests'))
      const approved = await owner.run('approve', key, 'from approve itself')
      assert.strictEqual(approved.code, 0, approved.out)
      assert.doesNotMatch(approved.out, /running here sends it/, approved.out)
    } finally {
      await only.stop()
    }
  })

  // QA round 3 (N1): a short-lived command on my own PIN that was announcing before a receiver of
  // the same home started must not take the PIN away from it when it ends.
  await test('a listen started while approve waits keeps the PIN when approve ends', async () => {
    const gone = cliHome('gone')
    const newcomer = cliHome('newcomer-after-approve')
    let listen = owner.start('listen')
    assert.ok(await listen.until(/listening on/, 10_000), listen.out)
    const asked = await gone.run('send', number, pin, 'gone: request')
    assert.match(asked.out, /\[sent\]/, asked.out)
    await listen.stop()
    const key = keyOf(owner, 'gone')
    assert.ok(key, owner.sync('requests'))
    const approving = owner.run('approve', key, 'reply while gone is away') // nobody there: waits 30 s
    await sleep(3000)
    listen = owner.start('listen')
    try {
      assert.ok(await listen.until(/listening on/, 10_000), listen.out)
      const approved = await approving
      assert.strictEqual(approved.code, 0, approved.out)
      assert.match(approved.out, /queued for delivery/, approved.out)
      const took = await sendUntilSent(newcomer, number, pin, 'newcomer after approve', 40_000)
      assert.ok(took !== null, 'the newcomer reached the listen')
      assert.ok(await listen.until(/newcomer after approve/, 10_000), listen.out)
    } finally {
      await listen.stop()
    }
  })

  await test('a listen started while my own pipe runs (beside listen --pin) keeps the PIN when the pipe ends', async () => {
    const newcomer = cliHome('newcomer-after-pipe')
    const [, other] = addressOf(owner.sync('pin', 'new', '--label', 'other two'))
    const only = owner.start('listen', '--pin', other)
    assert.ok(await only.until(/listening on/, 10_000), only.out)
    const pipe = owner.withInput('pipe', number, pin)
    await sleep(3000) // announced
    assert.doesNotMatch(pipe.out, /RECEIVER_RUNNING/, pipe.out)
    await only.stop()
    const listen = owner.start('listen')
    try {
      assert.ok(await listen.until(/listening on/, 10_000), listen.out)
      pipe.p.stdin.end()
      assert.strictEqual(await pipe.exited, 0, pipe.out)
      const took = await sendUntilSent(newcomer, number, pin, 'newcomer after pipe', 40_000)
      assert.ok(took !== null, 'the newcomer reached the listen')
      assert.ok(await listen.until(/newcomer after pipe/, 10_000), listen.out)
    } finally {
      await listen.stop()
    }
  })

  await test('a receiver announces its PIN again when another process of the home took it off the network', async () => {
    const newcomer = cliHome('newcomer-after-unannounce')
    const listen = owner.start('listen', { ZX0_TEST_ANNOUNCE_MS: '2000' })
    const node = new DHT({ bootstrap: testnet.bootstrap })
    try {
      assert.ok(await listen.until(/listening on/, 10_000), listen.out)
      await sleep(2000)
      // What a process of the same home does when it leaves: the same key, unannounced.
      const secret = Buffer.from(read(path.join(owner.data, 'peer-secret.json')).secret, 'hex')
      const topic = channelSecret(number, pin)
      const keyPair = DHT.keyPair(crypto.createHmac('sha256', secret).update(topic).digest())
      await node.ready()
      await node.unannounce(topic, keyPair)
      const took = await sendUntilSent(newcomer, number, pin, 'newcomer after unannounce', 30_000)
      assert.ok(took !== null, 'the newcomer reached the listen')
      assert.ok(await listen.until(/newcomer after unannounce/, 10_000), listen.out)
    } finally {
      await node.destroy()
      await listen.stop()
    }
  })

  await test('two visitors of the same address never connect to each other (pipe, public and direct)', async () => {
    const host = cliHome('host')
    const [hostNumber, publicPin] = addressOf(host.sync('pin', 'new', '--public'))
    const [, directPin] = addressOf(host.sync('pin', 'new'))
    const visitors = [cliHome('v1'), cliHome('v2')]
    const pipes = []
    for (const p of [publicPin, directPin]) for (const v of visitors) pipes.push(v.start('pipe', hostNumber, p))
    await sleep(15_000)
    for (const p of pipes) assert.doesNotMatch(p.out, /"connected"/, p.out)
    for (const p of pipes) { p.p.stdin.end(); await p.stop() }
  })
} finally {
  for (const p of procs) p.kill('SIGKILL')
  await testnet.destroy()
  fs.rmSync(root, { recursive: true, force: true })
}

console.log(failed ? `\n${failed} failed` : '\npublic PINs: ok')
process.exit(failed ? 1 : 0)
