/**
 * The long-running commands, as a service manager or an agent drives them: `c0x0 pipe` keeps its
 * stdout JSON-only and goes on after a bad line, takes a message only as `send` does, and on my own
 * PIN waits like `listen` when another device knocks; `c0x0 listen` stops on SIGTERM as on ctrl+c,
 * runs --exec for what it already received before it ends, stops an --exec command with all it
 * started, and ends quietly when the reader of its stdout is gone. Local hyperdht testnet.
 */
import assert from 'assert'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawn, spawnSync } from 'child_process'
import { fileURLToPath } from 'url'
import createTestnet from 'hyperdht/testnet.js'
import { createReporter } from '../src/commands/listen-report.js'

const CLI = fileURLToPath(new URL('../bin/c0x0.js', import.meta.url))
const root = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-daemons-'))
const testnet = await createTestnet(3)
const env = { ZX0_TEST_BOOTSTRAP: testnet.bootstrap.map(n => `${n.host}:${n.port}`).join(','), ZX0_WEB_CHAT: 'off', ZX0_PUBLIC_RELAYS: '', ZX0_RELAY: '', ZX0_PUSH: 'off' }
const cleanup = []
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const POSIX = process.platform !== 'win32'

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
const lines = text => text.split('\n').filter(Boolean)

// A CLI user with its own HOME. spawnSync only where no network is used: the testnet runs here.
function cliUser(who) {
  const home = path.join(root, who)
  fs.mkdirSync(home, { recursive: true })
  const options = { env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, ...env } }
  delete options.env.ZX0_HOME
  const sync = (...args) => spawnSync(process.execPath, [CLI, ...args], { ...options, encoding: 'utf8' })
  sync('init')
  const number = sync('whoami').stdout.match(/0x0-\d{3}-\d{4}-\d{4}/)[0]
  // A long-running command: stdout and stderr apart, JSON lines in and out.
  const start = (...args) => startWith({}, ...args)
  const startWith = (extraEnv, ...args) => {
    const proc = spawn(process.execPath, [CLI, ...args], { ...options, env: { ...options.env, ...extraEnv } })
    const p = { proc, out: '', err: '', code: undefined }
    proc.stdout.on('data', d => { p.out += d })
    proc.stderr.on('data', d => { p.err += d })
    p.exited = new Promise(resolve => proc.on('close', (code, signal) => { p.code = code; resolve({ code, signal }) }))
    p.send = line => proc.stdin.write((typeof line === 'string' ? line : JSON.stringify(line)) + '\n')
    p.events = () => lines(p.out).map(l => JSON.parse(l))
    cleanup.push(() => { if (p.code === undefined) proc.kill('SIGKILL') })
    return p
  }
  // A one-shot command that uses the network.
  const run = (...args) => {
    const p = start(...args)
    return p.exited.then(({ code }) => ({ code, out: p.out + p.err }))
  }
  return { home, number, sync, start, startWith, run }
}

try {
  const a = cliUser('a')
  const b = cliUser('b')
  const c = cliUser('c')
  const pin = a.sync('pin', 'new', '-l', 'daemons').stdout.match(/pin\s+([0-9a-f]{16})/)[1]

  await test('pipe: an address that is not one is told as JSON; the usage goes to stderr', async () => {
    for (const args of [['notanumber', '1234'], [a.number, '../../etc']]) {
      const r = b.sync('pipe', ...args)
      assert.strictEqual(r.status, 1)
      assert.deepStrictEqual(JSON.parse(r.stdout), { type: 'error', code: 'INVALID_ADDRESS', message: 'not an address: use a link, or <number> <pin>' })
    }
    // A link or number without a PIN is not an address either.
    const r = b.sync('pipe', a.number)
    assert.strictEqual(r.status, 1)
    assert.strictEqual(JSON.parse(r.stdout).code, 'INVALID_ADDRESS')
    assert.match(r.stderr, /^\/\/ usage: pipe/)
  })

  let mine // a.number's pipe on its own PIN, kept open for the next test
  await test('pipe: a bad line is told and the pipe goes on; a message is checked as send checks it', async () => {
    mine = a.start('pipe', a.number, pin)
    await sleep(1000)
    const theirs = b.start('pipe', a.number, pin)
    await until(() => /"connected"/.test(theirs.out) && /"connected"/.test(mine.out), 'both connected')

    for (const line of ['null', '[1]', '42', '"text"']) theirs.send(line)
    for (const content of [undefined, 123, { a: 1 }, '', '  \n ', 'x'.repeat(65_537)]) theirs.send({ type: 'message', content })
    // U+2028 is valid inside a JSON string, and ends no line; a \r before the \n is fine.
    theirs.send(JSON.stringify({ type: 'message', content: 'a\u2028b' }))
    theirs.send('{"type":"message","content":"crlf"}\r')
    theirs.send({ type: 'ping' })
    await until(() => /pong/.test(theirs.out), 'pong')
    await until(() => /crlf/.test(mine.out), 'the last message')
    // `sent` once their side confirmed it.
    await until(() => theirs.events().filter(e => e.type === 'sent').length === 2, 'both confirmed')

    const events = theirs.events()
    assert.strictEqual(events.filter(e => e.code === 'UNKNOWN_CMD').length, 4, theirs.out)
    assert.strictEqual(events.filter(e => e.code === 'INVALID_MESSAGE').length, 6, theirs.out)
    assert.deepStrictEqual(events.filter(e => e.type === 'sent').map(e => e.content), ['a\u2028b', 'crlf'])
    assert.ok(theirs.code === undefined, 'the pipe is still running')
    // What reaches the other side is only what was told as sent.
    const got = mine.events().filter(e => e.type === 'message')
    assert.deepStrictEqual(got.map(e => e.content), ['a\u2028b', 'crlf'])
    // Written escaped, so a reader that splits lines at U+2028 gets the whole line.
    assert.ok(mine.out.includes('a\\u2028b'), mine.out)
    // On my own PIN the other side is their device, not my own number.
    const connected = mine.events().find(e => e.type === 'connected')
    assert.notStrictEqual(connected.peer, a.number)
    assert.match(connected.peer, /^[0-9a-f]{4}-[0-9a-f]{4}$/)
    assert.strictEqual(got[0].from, connected.peer)
    assert.strictEqual(theirs.events().find(e => e.type === 'connected').peer, a.number)

    theirs.send({ type: 'disconnect' })
    assert.strictEqual((await theirs.exited).code, 0)
    await until(() => /"disconnected"/.test(mine.out), 'disconnected')
  })

  await test('pipe on my own PIN: another device is told about and turned away; the pipe goes on waiting', async () => {
    const other = c.start('pipe', a.number, pin)
    await until(() => /peer_waiting/.test(mine.out), 'peer_waiting')
    await until(() => /NOT_LET_IN/.test(other.out), 'NOT_LET_IN on the other side')
    // Longer than the grace a one-shot command gives the known device.
    await sleep(12_000)
    assert.strictEqual(mine.code, undefined, mine.out)
    assert.strictEqual(mine.events().filter(e => e.type === 'peer_waiting').length, 1, mine.out)
    assert.strictEqual(other.events().filter(e => e.code === 'NOT_LET_IN').length, 1, other.out)
    other.proc.stdin.end()
    await other.exited

    // The device the PIN belongs to still gets through.
    const theirs = b.start('pipe', a.number, pin)
    await until(() => /"connected"/.test(theirs.out), 'connected again')
    theirs.send({ type: 'message', content: 'still here' })
    await until(() => /still here/.test(mine.out), 'the message')
    theirs.proc.stdin.end()
    await theirs.exited

    // A reader of stdout that went away ends it quietly.
    mine.proc.stdout.destroy()
    const again = b.start('pipe', a.number, pin)
    await until(() => /"connected"/.test(again.out), 'connected')
    again.send({ type: 'message', content: 'nobody reads this' })
    const { code } = await Promise.race([mine.exited, sleep(10_000).then(() => ({ code: 'still running' }))])
    assert.strictEqual(code, 0)
    assert.doesNotMatch(mine.err, /Error|at /, mine.err)
    again.proc.stdin.end()
    await again.exited
  })

  await test('listen: an unknown --pin, or nothing to wait for, says what to do', async () => {
    const r = a.sync('listen', '--pin', 'ffff')
    assert.strictEqual(r.status, 1)
    assert.match(r.stdout, /pin ffff not found/)
    const e = cliUser('empty')
    for (const p of JSON.parse(fs.readFileSync(path.join(e.home, '.0x0', 'pins.json'), 'utf8'))) e.sync('pin', 'revoke', p.value)
    const empty = e.sync('listen')
    assert.strictEqual(empty.status, 0)
    assert.match(empty.stdout, /make a pin: c0x0 pin new/)
  })

  // --exec goes through the shell; SIGTERM is how launchd and systemd stop it.
  if (POSIX) await test('listen: SIGTERM stops it after the --exec runs for what it received', async () => {
    const hook = path.join(a.home, 'hook.jsonl')
    const listen = a.start('listen', '--json', '--pin', pin, '--exec', `cat >> "${hook}"; sleep 1`)
    await until(() => /listening/.test(listen.err), 'listening')
    for (const content of ['s1', 's2', 's3']) {
      const sent = await b.run('send', a.number, pin, content)
      assert.strictEqual(sent.code, 0, sent.out)
    }
    await until(() => /s3/.test(listen.out), 'all three on stdout')
    listen.proc.kill('SIGTERM')
    const { code } = await listen.exited
    assert.strictEqual(code, 0, listen.err)
    assert.match(listen.err, /running --exec for \d message\(s\) first/)
    // The messages the pipes above received on this PIN ran first (--exec runs for every message
    // this home received, exec-pending.jsonl); then these, in order.
    const ran = lines(fs.readFileSync(hook, 'utf8')).map(l => JSON.parse(l).content)
    assert.ok(ran.includes('crlf') && ran.includes('still here'), ran.join())
    assert.deepStrictEqual(ran.filter(c => /^s\d$/.test(c)), ['s1', 's2', 's3'])
  })

  await test('listen: a reader of stdout that went away ends it quietly; the rest stays with the sender', async () => {
    const listen = a.start('listen', '--json', '--pin', pin)
    await until(() => /listening/.test(listen.err), 'listening')
    listen.proc.stdout.destroy()
    await b.run('send', a.number, pin, 'first')
    const { code } = await Promise.race([listen.exited, sleep(10_000).then(() => ({ code: 'still running' }))])
    assert.strictEqual(code, 0, listen.err)
    assert.doesNotMatch(listen.err, /EPIPE|Error|at /, listen.err)
    const second = await b.run('send', a.number, pin, 'second')
    assert.match(second.out, /queued/, second.out)
  })

  await test('listen: SIGHUP (a closed terminal) stops it as SIGTERM does', async () => {
    const listen = a.start('listen', '--pin', pin)
    await until(() => /listening/.test(listen.out), 'listening')
    listen.proc.kill('SIGHUP')
    const { code, signal } = await listen.exited
    assert.strictEqual(code, 0, `${signal} ${listen.out}${listen.err}`)
    assert.match(listen.out, /stopping/)
  })

  await test('listen: a pins.json damaged while it runs is said once; it goes on waiting', async () => {
    const e = cliUser('damaged')
    const listen = e.startWith({ ZX0_TEST_RESCAN_MS: '300' }, 'listen')
    await until(() => /listening/.test(listen.out), 'listening')
    const file = path.join(e.home, '.0x0', 'pins.json')
    const good = fs.readFileSync(file, 'utf8')
    fs.writeFileSync(file, '{"broken": ')
    await sleep(2000)
    assert.strictEqual(listen.code, undefined, listen.out + listen.err)
    assert.strictEqual((listen.out.match(/\/\/ damaged file/g) ?? []).length, 1, listen.out)
    assert.doesNotMatch(listen.out + listen.err, /\n\s+at /)
    fs.writeFileSync(file, good)
    await sleep(1000)
    listen.proc.kill('SIGINT')
    assert.strictEqual((await listen.exited).code, 0)
  })

  const pub = a.sync('pin', 'new', '--public').stdout.match(/pin\s+([0-9a-f]{16})/)[1]

  await test('pipe: the first session to an address is kept in its history', async () => {
    const d = cliUser('first-session')
    const owner = a.start('listen', '--pin', pub)
    await until(() => /listening/.test(owner.out), 'listening')
    try {
      const theirs = d.start('pipe', a.number, pub)
      await until(() => /"connected"/.test(theirs.out), 'connected')
      theirs.send({ type: 'message', content: 'said in the first session' })
      await until(() => /"sent"/.test(theirs.out), 'sent')
      theirs.proc.stdin.end()
      await theirs.exited
      assert.match(d.sync('read', a.number, pub).stdout, /said in the first session/)
    } finally {
      owner.proc.kill('SIGINT')
      await owner.exited
    }
  })

  await test('pipe on my own public PIN: a reply says whom it is for, and goes only to them', async () => {
    const mine = a.start('pipe', a.number, pub)
    await sleep(2000)
    const v1 = cliUser('requester-1')
    const v2 = cliUser('requester-2')
    const p1 = v1.start('pipe', a.number, pub)
    const p2 = v2.start('pipe', a.number, pub)
    await until(() => /"connected"/.test(p1.out) && /"connected"/.test(p2.out), 'both requesters connected')
    p1.send({ type: 'message', content: 'from one' })
    p2.send({ type: 'message', content: 'from two' })
    await until(() => mine.events().filter(e => e.type === 'message').length === 2, 'both requests')
    const one = mine.events().find(e => e.content === 'from one').from
    const two = mine.events().find(e => e.content === 'from two').from
    assert.notStrictEqual(one, two)

    mine.send({ type: 'message', content: 'for nobody in particular' })
    mine.send({ type: 'message', content: 'for nobody known', to: 'ffff-ffff' })
    mine.send({ type: 'message', content: 'for one only', to: one })
    await until(() => /for one only/.test(p1.out), 'the reply')
    await until(() => mine.events().some(e => e.type === 'sent' && e.to === one), 'sent, to them')
    await sleep(1000)
    assert.doesNotMatch(p2.out, /for one only|for nobody/)
    const errors = mine.events().filter(e => e.type === 'error').map(e => e.code)
    assert.deepStrictEqual(errors, ['INVALID_MESSAGE', 'PEER_OFFLINE'], mine.out)
    // Their thread on the PIN has the request and the reply.
    assert.match(a.sync('read', pub).stdout, /for one only/)
    for (const p of [p1, p2, mine]) { p.proc.stdin.end(); await p.exited }
  })

  await test('pipe: a message their side did not confirm is told as queued and stays in the queue', async () => {
    // Homes of its own: a process of an earlier test still running for `a` (a slow CI runner)
    // would confirm the message on the same address.
    const o = cliUser('unconfirmed-owner')
    const v = cliUser('unconfirmed-visitor')
    const opin = o.sync('pin', 'new', '-l', 'unconfirmed').stdout.match(/pin\s+([0-9a-f]{16})/)[1]
    const listen = o.start('listen', '--pin', opin)
    await until(() => /listening/.test(listen.out + listen.err), 'listening')
    const theirs = v.start('pipe', o.number, opin)
    await until(() => /"connected"/.test(theirs.out), 'connected')
    // Their hello (which says they confirm what they get) comes just after: killed before it, they
    // would count as an older 0x0 that never confirms, and the message as written (legacy-ack.js).
    await sleep(1500)
    listen.proc.kill('SIGKILL')
    await listen.exited
    await sleep(300)
    theirs.send({ type: 'message', content: 'nobody confirms this' })
    theirs.proc.stdin.end()
    await theirs.exited
    const events = theirs.events()
    assert.ok(!events.some(e => e.type === 'sent' && e.content === 'nobody confirms this'), theirs.out)
    assert.ok(events.some(e => e.type === 'queued' && e.content === 'nobody confirms this'), theirs.out)
    assert.match(v.sync('queue').stdout, /nobody confirms this/)
  })

  // --exec runs once for every message this home received: also for what `send` received while
  // no listen ran, and again for one whose command was killed with listen (at least once).
  if (POSIX) await test('listen --exec: a reply `send` received runs later; a run killed with listen runs again; none twice', async () => {
    const x = cliUser('exec-agent')
    const y = cliUser('exec-owner')
    const xPin = x.sync('pin', 'new').stdout.match(/pin\s+([0-9a-f]{16})/)[1]
    const yPin = y.sync('pin', 'new').stdout.match(/pin\s+([0-9a-f]{16})/)[1]
    const journal = path.join(x.home, '.0x0', 'exec-pending.jsonl')
    const hook = path.join(x.home, 'hook.jsonl')
    const hookLines = () => fs.existsSync(hook) ? lines(fs.readFileSync(hook, 'utf8')).map(l => JSON.parse(l)) : []
    const journalIds = () => fs.existsSync(journal) ? lines(fs.readFileSync(journal, 'utf8')).map(l => JSON.parse(l).id) : []

    // A reply the owner left queued on its PIN (as c0x0 mcp or web leave one) goes out to the next
    // device there: here x's `send`, while no listen runs on x.
    const yPins = JSON.parse(fs.readFileSync(path.join(y.home, '.0x0', 'pins.json'), 'utf8'))
    const own = yPins.find(p => p.value === yPin)
    fs.appendFileSync(path.join(y.home, '.0x0', 'queue.jsonl'), JSON.stringify({ id: '11111111-2222-4333-8444-555555555555', type: 'pin', pinId: own.id, pinValueHash: own.valueHash, theirNumber: null, pin: null, content: 'reply while listen is down', timestamp: Date.now(), expiresAt: Date.now() + 3_600_000 }) + '\n')
    const owner = y.start('pipe', y.number, yPin)
    await sleep(1500)
    const sent = await x.run('send', y.number, yPin, 'hello owner')
    assert.strictEqual(sent.code, 0, sent.out)
    assert.match(sent.out, /reply while listen is down/, sent.out)
    owner.proc.stdin.end()
    await owner.exited
    assert.strictEqual(journalIds().length, 1, 'kept for --exec')

    // The next listen --exec runs it first, once; and once for what it receives itself, while its
    // re-scans (every 300 ms here) find the journal with that message still in it.
    let listen = x.startWith({ ZX0_TEST_RESCAN_MS: '300' }, 'listen', '--json', '--exec', `cat >> "${hook}"; sleep 1`)
    await until(() => /listening/.test(listen.err), 'listening')
    assert.match(listen.err, /--exec: 1 message\(s\) received while it did not run/)
    await until(() => hookLines().length === 1, 'the hook for the reply')
    const reply = hookLines()[0]
    assert.strictEqual(reply.content, 'reply while listen is down')
    assert.strictEqual(reply.via, 'contact')
    assert.strictEqual(reply.from, `${y.number}/${yPin}`)
    assert.strictEqual(reply.sender_id, '11111111-2222-4333-8444-555555555555', 'the sender\'s own id')
    assert.match(reply.id, /^[0-9a-f]{32}$/, 'the id of the message in this home (scoped to the address and device)')
    assert.ok(!listen.out.includes('reply while listen is down'), 'not printed again')
    const first = await y.run('send', x.number, xPin, 'normal path')
    assert.strictEqual(first.code, 0, first.out)
    await until(() => hookLines().length === 2, 'the hook for the new message')
    await sleep(2500)
    assert.deepStrictEqual(hookLines().map(e => e.content), ['reply while listen is down', 'normal path'])
    assert.strictEqual(hookLines()[1].via, 'pin')
    assert.ok(hookLines()[1].id)
    await until(() => journalIds().length === 0, 'the journal emptied')
    listen.proc.kill('SIGINT')
    await listen.exited

    // Killed (SIGKILL, with its command) while the command ran: it runs again at the next start.
    listen = x.start('listen', '--json', '--exec', `cat >> "${hook}"; sleep 616`)
    await until(() => /listening/.test(listen.err), 'listening')
    const killed = await y.run('send', x.number, xPin, 'killed mid-hook')
    assert.strictEqual(killed.code, 0, killed.out)
    await until(() => hookLines().length === 3, 'the hook started')
    // As a rebuilt sandbox goes: listen and its command together (the command holds listen's stderr).
    listen.proc.kill('SIGKILL')
    spawnSync('pkill', ['-f', 'sleep 616'])
    await listen.exited
    listen = x.start('listen', '--json', '--exec', `cat >> "${hook}"`)
    await until(() => hookLines().length === 4, 'the hook again')
    await sleep(1000)
    const runs = hookLines().filter(e => e.content === 'killed mid-hook')
    assert.strictEqual(runs.length, 2, JSON.stringify(hookLines()))
    assert.strictEqual(runs[0].id, runs[1].id, 'the same id both times')
    assert.strictEqual(hookLines().length, 4)
    await until(() => journalIds().length === 0, 'the journal emptied')
    listen.proc.kill('SIGINT')
    await listen.exited
  })

  if (POSIX) await test('--exec journal: kept before it runs, left after; a run stopped with listen stays', async () => {
    const file = path.join(root, 'journal.jsonl')
    const kept = new Map()
    const journal = {
      add: e => kept.has(e.id) ? false : (kept.set(e.id, e), true),
      list: () => [...kept.values()].map(event => ({ id: event.id, event })),
      remove: id => kept.delete(id)
    }
    const report = createReporter({ exec: `cat >> "${file}"; sleep 0.3`, log: () => {}, warn: () => {}, journal })
    report({ line: '', event: { id: 'j1', type: 'message', content: 'j1' } })
    assert.ok(kept.has('j1'), 'kept before it runs')
    assert.strictEqual(report.runPending(), 0, 'one queued here is not queued again')
    kept.set('j0', { id: 'j0', type: 'message', content: 'j0' })
    assert.strictEqual(report.runPending(), 1)
    await until(() => kept.size === 0, 'both left the journal', 5_000)
    assert.deepStrictEqual(lines(fs.readFileSync(file, 'utf8')).map(l => JSON.parse(l).content), ['j1', 'j0'])

    const slow = createReporter({ exec: 'sleep 617', log: () => {}, warn: () => {}, journal })
    slow({ line: '', event: { id: 'j2', type: 'message', content: 'j2' } })
    await sleep(300)
    await slow.drain(200)
    await sleep(300)
    assert.ok(kept.has('j2'), 'stopped with listen: kept for the next start')
  })

  await test('receiver lock: one from another machine, from before a restart, or of a reused pid is stale, without ps in PATH', async () => {
    const f = cliUser('locks')
    f.sync('pin', 'new')
    const lockFile = path.join(f.home, '.0x0', 'receiver.lock')
    const other = spawn('sleep', ['60']) // alive, and not a receiver
    cleanup.push(() => other.kill('SIGKILL'))
    await sleep(200)
    const noPs = { PATH: path.join(root, 'no-such-dir') }
    const stale = [
      { pid: other.pid, startedAt: Date.now() - 86_400_000 }, // it started long after the lock
      { pid: other.pid, startedAt: Date.now(), host: 'some-other-machine' },
      { pid: other.pid, startedAt: Date.now(), host: os.hostname(), bootedAt: Date.now() - 10 * 86_400_000 }
    ]
    for (const lock of stale) {
      fs.writeFileSync(lockFile, JSON.stringify(lock))
      const listen = f.startWith(noPs, 'listen')
      await until(() => /listening|another/.test(listen.out + listen.err) || listen.code !== undefined, 'started or refused')
      assert.match(listen.out, /listening/, JSON.stringify(lock) + listen.out + listen.err)
      listen.proc.kill('SIGINT')
      await listen.exited
    }
    // The same pid, here, since then: it counts.
    fs.writeFileSync(lockFile, JSON.stringify({ pid: other.pid, startedAt: Date.now(), host: os.hostname() }))
    const refused = f.sync('listen')
    assert.strictEqual(refused.status, 1)
    assert.match(refused.stdout, /^\/\/ another c0x0 \(listen, mcp or web\) already receives for this home \(pid \d+\)\. stop it first$/m)
    fs.rmSync(lockFile)
  })

  await test('receiver lock: of listens started together over a stale lock, one runs', async () => {
    const g = cliUser('race')
    g.sync('pin', 'new')
    const lockFile = path.join(g.home, '.0x0', 'receiver.lock')
    for (let round = 0; round < 3; round++) {
      fs.writeFileSync(lockFile, JSON.stringify({ pid: 2 ** 22 + 4321, startedAt: Date.now() }))
      const all = [1, 2, 3, 4].map(() => g.start('listen'))
      await until(() => all.every(l => l.code !== undefined || /listening/.test(l.out)), 'all decided', 20_000)
      await sleep(500)
      const running = all.filter(l => l.code === undefined)
      assert.strictEqual(running.length, 1, all.map(l => l.out + l.err).join('\n---\n'))
      for (const l of all.filter(l => l.code !== undefined)) assert.match(l.out, /another c0x0 listen already receives/)
      running[0].proc.kill('SIGINT')
      await running[0].exited
    }
  })

  if (POSIX) {
    await test('--exec: a command past its time is stopped with everything it started', async () => {
      const file = path.join(root, 'child.pid')
      const report = createReporter({ exec: `sleep 613 & echo $! > "${file}"; wait`, log: () => {}, warn: () => {}, timeoutMs: 500 })
      report({ line: '', event: { type: 'message', content: 'x' } })
      await until(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8').trim(), 'the child started', 5_000)
      const pid = Number(fs.readFileSync(file, 'utf8'))
      assert.ok(alive(pid))
      await until(() => !alive(pid), 'the child stopped', 5_000)
      await report.drain(1_000)
    })

    await test('--exec: on stop, the runs still to come happen first, for up to the limit given', async () => {
      const file = path.join(root, 'drain.jsonl')
      const report = createReporter({ exec: `cat >> "${file}"`, log: () => {}, warn: () => {} })
      for (const content of ['d1', 'd\u20282', 'd3']) report({ line: '', event: { type: 'message', content } })
      assert.strictEqual(report.pending(), 3)
      await report.drain(10_000)
      assert.deepStrictEqual(lines(fs.readFileSync(file, 'utf8')).map(l => JSON.parse(l).content), ['d1', 'd\u20282', 'd3'])
      // One line each, as --json writes it: a reader that ends lines at U+2028 gets whole ones.
      assert.ok(!fs.readFileSync(file, 'utf8').includes('\u2028'))

      // A command that takes too long is stopped at the limit, and what comes after it is skipped.
      const slow = createReporter({ exec: `echo run >> "${file}.slow"; sleep 614`, log: () => {}, warn: () => {} })
      for (const content of ['e1', 'e2']) slow({ line: '', event: { type: 'message', content } })
      const started = Date.now()
      await slow.drain(1_000)
      assert.ok(Date.now() - started < 5_000)
      await sleep(500)
      assert.strictEqual(lines(fs.readFileSync(`${file}.slow`, 'utf8')).length, 1)
      assert.strictEqual(spawnSync('pgrep', ['-f', 'sleep 614']).stdout.toString().trim(), '')
    })
  }
} finally {
  for (const fn of cleanup.reverse()) await Promise.resolve().then(fn).catch(() => {})
  await testnet.destroy()
  fs.rmSync(root, { recursive: true, force: true })
}

console.log(failed ? `\n${failed} failed` : '\nlisten and pipe as daemons: ok')
process.exit(failed ? 1 : 0)
