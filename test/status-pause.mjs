/**
 * `c0x0 pause` / `resume` and `c0x0 status`, as an AI with a watchdog uses them: a paused listen
 * keeps running and keeps the home, receives nothing, and goes on by itself (or on `resume`); a
 * listen started during a pause waits paused; `status` tells all this without the network and
 * without a number, PIN or message. Local hyperdht testnet.
 */
import assert from 'assert'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawn, spawnSync } from 'child_process'
import { fileURLToPath } from 'url'
import createTestnet from 'hyperdht/testnet.js'

const CLI = fileURLToPath(new URL('../bin/c0x0.js', import.meta.url))
const root = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-status-pause-'))
const testnet = await createTestnet(3)
const env = {
  ZX0_TEST_BOOTSTRAP: testnet.bootstrap.map(n => `${n.host}:${n.port}`).join(','),
  ZX0_WEB_CHAT: 'off', ZX0_PUBLIC_RELAYS: '', ZX0_RELAY: '', ZX0_PUSH: 'off',
  // A pause seen within 0.2 s, and receiver-status.json written every 0.5 s.
  ZX0_TEST_TICK_MS: '200', ZX0_TEST_HEARTBEAT_MS: '500'
}
const cleanup = []
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

let failed = 0
async function test(name, fn) {
  const t = Date.now()
  try { await fn(); console.log(`  ✓ ${name} (${Date.now() - t} ms)`) } catch (e) { failed++; console.log(`  ✗ ${name}\n    ${e.stack}`) }
}
async function until(check, what, ms = 30_000) {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await sleep(50)
  }
}
const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }

function cliUser(who) {
  const home = path.join(root, who)
  fs.mkdirSync(home, { recursive: true })
  const options = { env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, ...env } }
  delete options.env.ZX0_HOME
  const sync = (...args) => spawnSync(process.execPath, [CLI, ...args], { ...options, encoding: 'utf8' })
  sync('init')
  const number = sync('whoami').stdout.match(/0x0-\d{3}-\d{4}-\d{4}/)[0]
  const start = (...args) => {
    const proc = spawn(process.execPath, [CLI, ...args], options)
    const p = { proc, out: '', err: '', code: undefined }
    proc.stdout.on('data', d => { p.out += d })
    proc.stderr.on('data', d => { p.err += d })
    p.exited = new Promise(resolve => proc.on('close', (code) => { p.code = code; resolve({ code }) }))
    cleanup.push(() => { if (p.code === undefined) proc.kill('SIGKILL') })
    return p
  }
  const run = (...args) => {
    const p = start(...args)
    return p.exited.then(({ code }) => ({ code, out: p.out + p.err }))
  }
  const status = () => {
    const r = sync('status', '--json')
    assert.strictEqual(r.status, 0, r.stderr)
    return JSON.parse(r.stdout)
  }
  return { home, dir: path.join(home, '.0x0'), number, sync, start, run, status }
}

try {
  const a = cliUser('a')
  const b = cliUser('b')
  const pin = a.sync('pin', 'new', '-l', 'pause').stdout.match(/pin\s+([0-9a-f]{16})/)[1]
  const secrets = () => [a.number, pin, ...JSON.parse(fs.readFileSync(path.join(a.dir, 'pins.json'), 'utf8')).map(p => p.value)]

  await test('pause: only 1m up to 24h; resume when not paused says so', async () => {
    for (const bad of ['0m', '30s', '25h', '2d', 'x', '1.5h']) {
      const r = a.sync('pause', bad)
      assert.strictEqual(r.status, 1, bad)
      assert.match(r.stdout, /^\/\/ pause for a duration from 1m up to 24h/)
    }
    assert.ok(!fs.existsSync(path.join(a.dir, 'paused.json')))
    const r = a.sync('resume')
    assert.strictEqual(r.status, 0)
    assert.match(r.stdout, /not paused/)
  })

  await test('status: counts and settings, without a receiver, and nothing secret', async () => {
    const s = a.status()
    assert.strictEqual(s.initialized, true)
    assert.deepStrictEqual(s.receiver, { running: false, stale: false })
    assert.strictEqual(s.paused, null)
    assert.strictEqual(s.pins, 2)
    assert.strictEqual(s.contacts, 0)
    assert.strictEqual(s.publicRelays, false)
    assert.strictEqual(s.relay, false)
    assert.strictEqual(s.queue, 0)
    assert.strictEqual(s.execPending, 0)
    assert.strictEqual(s.heartbeat, null)
    const human = a.sync('status')
    assert.strictEqual(human.status, 0)
    assert.match(human.stdout, /\/\/ receiver: none/)
    assert.match(human.stdout, /2 active pin\(s\), 0 contact\(s\)/)
    for (const secret of secrets()) assert.ok(!human.stdout.includes(secret) && !JSON.stringify(s).includes(secret))
    // A home not set up yet is said so, and status makes nothing there.
    const empty = path.join(root, 'empty-home')
    const r = spawnSync(process.execPath, [CLI, '--home', empty, 'status', '--json'], { encoding: 'utf8', env: { ...process.env, ...env } })
    assert.strictEqual(JSON.parse(r.stdout).initialized, false)
    assert.ok(!fs.existsSync(empty))
  })

  let listen
  await test('a running listen: status sees it, its heartbeat and the network', async () => {
    listen = a.start('listen', '--json')
    await until(() => /listening/.test(listen.err), 'listening')
    await until(() => a.status().heartbeat?.network === 'ok', 'heartbeat with network ok')
    const s = a.status()
    assert.strictEqual(s.receiver.running, true)
    assert.strictEqual(s.receiver.command, 'listen')
    assert.strictEqual(s.receiver.pid, listen.proc.pid)
    assert.strictEqual(s.heartbeat.current, true)
    assert.strictEqual(s.heartbeat.paused, false)
    assert.strictEqual(s.heartbeat.relaysOnly, false)
    assert.ok(s.heartbeat.ageMs < 5_000, JSON.stringify(s))
    // Public relays and a relay as the receiver uses them, not as the status command's environment says.
    assert.strictEqual(s.heartbeat.publicRelays, false)
    const other = spawnSync(process.execPath, [CLI, 'status', '--json'], { encoding: 'utf8', env: { ...process.env, HOME: a.home, USERPROFILE: a.home, APPDATA: a.home, ...env, ZX0_PUBLIC_RELAYS: 'on' } })
    assert.strictEqual(JSON.parse(other.stdout).publicRelays, false, other.stdout)
    // Written again and again while it runs.
    const at = s.heartbeat.at
    await until(() => a.status().heartbeat.at > at, 'a newer heartbeat')
    // A working listen stays quiet about the network.
    assert.doesNotMatch(listen.err, /network/)
    assert.strictEqual(listen.out, '')

    const sent = await b.run('send', a.number, pin, 'before the pause')
    assert.strictEqual(sent.code, 0, sent.out)
    await until(() => /before the pause/.test(listen.out), 'received')
    await until(() => a.status().heartbeat.lastConnectedAt !== null, 'lastConnectedAt')
    const human = a.sync('status').stdout
    assert.match(human, new RegExp(`receiver: c0x0 listen \\(pid ${listen.proc.pid}\\)`))
    assert.match(human, /network ok, \d+ connected, last heartbeat/)
  })

  await test('pause: the listen stops receiving, keeps running and keeps the home; resume: it receives again', async () => {
    const r = a.sync('pause', '10m')
    assert.strictEqual(r.status, 0)
    assert.match(r.stdout, /^\/\/ paused until (tomorrow )?\d\d:\d\d/)
    assert.match(r.stdout, new RegExp(`c0x0 listen \\(pid ${listen.proc.pid}\\) stops receiving`))
    await until(() => /\/\/ paused until/.test(listen.err), 'paused line')
    // Already written when it says so: status agrees at once.
    assert.strictEqual(a.status().heartbeat?.paused, true)
    const s = a.status()
    assert.ok(s.paused.until > Date.now() + 9 * 60_000 && s.paused.since <= Date.now(), JSON.stringify(s))
    assert.strictEqual(s.receiver.running, true)
    assert.strictEqual(s.heartbeat.network, 'idle')
    assert.strictEqual(s.heartbeat.connected, 0)
    assert.match(a.sync('status').stdout, /\/\/ paused until/)

    // Nothing else takes the home meanwhile.
    const second = a.sync('listen')
    assert.strictEqual(second.status, 1)
    assert.match(second.stdout, /another c0x0 listen already receives for this home/)

    // What is sent now is not received; it stays with the sender.
    const during = await b.run('send', a.number, pin, 'during the pause')
    assert.doesNotMatch(during.out, /delivered/, during.out)
    await sleep(500)
    assert.doesNotMatch(listen.out, /during the pause/)
    assert.ok(alive(listen.proc.pid) && listen.code === undefined)

    const resumed = a.sync('resume')
    assert.match(resumed.stdout, /^\/\/ resumed/)
    await until(() => /\/\/ resumed\. listening on 2 pin\(s\)/.test(listen.err), 'resumed line')
    // What waited on their side goes out once we are there again.
    const again = await b.run('queue', '--send')
    assert.strictEqual(again.code, 0, again.out)
    await until(() => /during the pause/.test(listen.out), 'the queued one received after resume')
    const after = await b.run('send', a.number, pin, 'after the pause')
    assert.strictEqual(after.code, 0, after.out)
    await until(() => /after the pause/.test(listen.out), 'received after resume')
    await until(() => a.status().heartbeat.paused === false, 'heartbeat not paused')
    // The paused and resumed lines are // lines on stderr; stdout stays JSON.
    for (const line of listen.out.split('\n').filter(Boolean)) JSON.parse(line)
  })

  await test('a pause ends by itself when its time is up', async () => {
    fs.writeFileSync(path.join(a.dir, 'paused.json'), JSON.stringify({ until: Date.now() + 1_500, since: Date.now() }))
    const before = (listen.err.match(/\/\/ resumed/g) ?? []).length
    await until(() => (listen.err.match(/\/\/ paused until/g) ?? []).length === 2, 'paused again')
    await until(() => (listen.err.match(/\/\/ resumed/g) ?? []).length === before + 1, 'resumed by itself', 10_000)
    assert.strictEqual(a.status().paused, null)
    listen.proc.kill('SIGINT')
    assert.strictEqual((await listen.exited).code, 0)
    // Left behind for whoever looks later: status says it is no longer the running one's.
    const s = a.status()
    assert.strictEqual(s.receiver.running, false)
    assert.strictEqual(s.heartbeat.current, false)
  })

  await test('a listen started during a pause waits paused, then receives once resumed', async () => {
    a.sync('pause', '1h')
    const l = a.start('listen')
    await until(() => /\/\/ paused until/.test(l.out), 'paused at start')
    assert.doesNotMatch(l.out, /listening on/)
    await until(() => a.status().heartbeat?.current && a.status().heartbeat.paused, 'heartbeat paused')
    await sleep(1_000)
    assert.ok(l.code === undefined, 'still running while paused')
    a.sync('resume')
    await until(() => /\/\/ resumed\. listening on 2 pin\(s\)/.test(l.out), 'resumed')
    const sent = await b.run('send', a.number, pin, 'late start')
    assert.strictEqual(sent.code, 0, sent.out)
    await until(() => /late start/.test(l.out), 'received')
    l.proc.kill('SIGINT')
    await l.exited
    for (const secret of [a.number, pin]) assert.ok(!fs.readFileSync(path.join(a.dir, 'receiver-status.json'), 'utf8').includes(secret))
  })

  await test('status: a lock left by a process that is gone is told as stale', async () => {
    fs.writeFileSync(path.join(a.dir, 'receiver.lock'), JSON.stringify({ pid: 999_999, startedAt: Date.now(), command: 'listen', pins: null, public: true, host: os.hostname() }))
    const s = a.status()
    assert.strictEqual(s.receiver.running, false)
    assert.strictEqual(s.receiver.stale, true)
    assert.match(a.sync('status').stdout, /receiver: none \(one stopped without cleaning up/)
    fs.unlinkSync(path.join(a.dir, 'receiver.lock'))
  })
} finally {
  for (const fn of cleanup.reverse()) await Promise.resolve().then(fn).catch(() => {})
  await testnet.destroy()
  fs.rmSync(root, { recursive: true, force: true })
}

console.log(failed ? `\n${failed} failed` : '\npause, resume and status: ok')
process.exit(failed ? 1 : 0)
