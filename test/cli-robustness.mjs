// QA round 2 (December 2026): what the other side sends never drives the terminal; damaged
// peer-secret.json / trust.json are one line at start; locks are only removed by who took them;
// stop signals leave a line; small option and wording fixes. No network: nothing answers at the
// bootstrap address, so a send only waits.
import assert from 'assert'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawn, spawnSync } from 'child_process'
import { fileURLToPath } from 'url'

const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '../bin/c0x0.js')
const temps = []
function tempHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-cli-robust-'))
  temps.push(dir)
  return dir
}
const baseEnv = { ...process.env, ZX0_WEB_CHAT: 'off', ZX0_PUBLIC_RELAYS: '', ZX0_RELAY: '', ZX0_PUSH: 'off', ZX0_TEST_BOOTSTRAP: '127.0.0.1:9' }
const runIn = (home, args, env = {}, opts = {}) => spawnSync(process.execPath, [bin, ...args], { env: { ...baseEnv, ZX0_HOME: home, ...env }, encoding: 'utf8', input: '', ...opts })
const out = r => r.stdout + r.stderr
const noTrace = r => assert.doesNotMatch(out(r), /\n\s+at |Error:/, out(r))
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const ADDRESS = ['0x0-111-2222-3333', 'abcdabcdabcdabcd']

// Storage modules read ZX0_HOME once, when first imported: this process seeds one home.
const seeded = tempHome()
process.env.ZX0_HOME = seeded
const { printable, localDateTime } = await import('../src/core/terminal-text.js')
const messagesStore = await import('../src/storage/messages.js')
const { withFileLock } = await import('../src/storage/home.js')

let count = 0
async function test(name, fn) {
  await fn()
  count++
  console.log(`  ✓ ${name}`)
}

// A command left waiting (nothing answers), stopped with `signal` after `ms`.
function stopAfter(home, args, signal, ms = 3000) {
  return new Promise(resolve => {
    const p = spawn(process.execPath, [bin, ...args], { env: { ...baseEnv, ZX0_HOME: home } })
    let text = ''
    p.stdout.on('data', d => { text += d })
    p.stderr.on('data', d => { text += d })
    const timer = setTimeout(() => p.kill(signal), ms)
    p.on('close', (code, sig) => { clearTimeout(timer); resolve({ code, sig, text }) })
  })
}

const HOSTILE = 'a\x1b]0;pwned\x07b\x1b[31mred\x1b[0m\rfake [00:00] [x] line\x9b2Jc\x1bcd\x00e\x1b]52;c;Zm9v\x1b\\f'
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/

try {
  await test('printable: escape sequences and control characters go, text and line breaks stay', () => {
    assert.equal(printable(HOSTILE), 'abredfake [00:00] [x] linecdef')
    assert.equal(printable('one\r\ntwo\n\tthree'), 'one\ntwo\n\tthree')
    assert.equal(printable('one\ntwo', { oneLine: true }), 'one ⏎ two')
    assert.equal(printable('日本語 🚀 ok'), '日本語 🚀 ok')
    // An OSC that never ends loses its introducer, not the rest of the message.
    assert.equal(printable('x\x1b]0;rest of it'), 'x0;rest of it')
    assert.equal(printable(undefined), '')
    assert.match(localDateTime(Date.UTC(2026, 11, 19, 12, 5)), /^2026-12-\d\d \d\d:\d\d$/)
  })

  await test('read, inbox and requests print what others sent without control characters; --json and storage keep it', () => {
    assert.equal(runIn(seeded, ['init']).status, 0)
    const direct = runIn(seeded, ['pin', 'new']).stdout.match(/pin\s+([0-9a-f]{16})/)[1]
    const lobby = runIn(seeded, ['pin', 'new', '--public']).stdout.match(/pin\s+([0-9a-f]{16})/)[1]
    messagesStore.append(direct, { from: 'peer', content: HOSTILE, isMine: false })
    messagesStore.append(direct, { from: 'peer', type: 'file', filename: 'x\x1b[2Jy.txt', isMine: false })
    messagesStore.append(lobby, { from: 'peer', content: HOSTILE, isMine: false, pubKeyHex: 'ab'.repeat(32) })
    for (const args of [['read', direct], ['read', lobby], ['inbox'], ['requests']]) {
      const r = runIn(seeded, args)
      assert.equal(r.status, 0, out(r))
      assert.doesNotMatch(r.stdout, CONTROLS, `${args.join(' ')}: ${JSON.stringify(r.stdout)}`)
      assert.match(r.stdout, /abred/, args.join(' '))
    }
    assert.match(runIn(seeded, ['read', direct]).stdout, /file: xy\.txt/)
    const json = JSON.parse(runIn(seeded, ['read', direct, '--json']).stdout)
    assert.equal(json[0].content, HOSTILE)
    assert.equal(json[1].filename, 'x\x1b[2Jy.txt')
    // The requests header has no // in the middle of the line.
    assert.match(runIn(seeded, ['requests']).stdout, /^\[[0-9a-f]{16}\]  1 request\(s\)$/m)
  })

  await test('inbox lists conversations with contacts (their replies), and --json as type "contact"', () => {
    assert.equal(runIn(seeded, ['contact', 'add', '0x0-123-4567-8901', 'beefbeefbeefbeef', '-l', 'shop']).status, 0)
    assert.equal(runIn(seeded, ['contact', 'add', '0x0-123-4567-8902', 'beefbeefbeefbeef']).status, 0)
    const contacts = JSON.parse(fs.readFileSync(path.join(seeded, 'contacts.json'), 'utf8'))
    const shop = contacts.find(c => c.label === 'shop')
    messagesStore.appendContact(shop.id, { from: 'me', content: 'is it open?', isMine: true })
    messagesStore.appendContact(shop.id, { from: shop.theirNumber, content: 'yes\x1b[2J, until 6', isMine: false })
    const r = runIn(seeded, ['inbox'])
    assert.equal(r.status, 0, out(r))
    assert.match(r.stdout, /^\/\/ contacts/m)
    assert.match(r.stdout, /0x0-123-4567-8901\/beefbeefbeefbeef\s+shop\s+\(2\)\s+yes, until 6/)
    assert.doesNotMatch(r.stdout, /0x0-123-4567-8902/, 'no conversation, not listed')
    assert.match(r.stdout, /c0x0 read <number>\/<pin>/)
    assert.doesNotMatch(r.stdout, CONTROLS)
    const list = JSON.parse(runIn(seeded, ['inbox', '--json']).stdout)
    assert.ok(Array.isArray(list))
    const entry = list.find(e => e.type === 'contact')
    assert.deepStrictEqual([entry.address, entry.label, entry.messageCount, entry.latest.content], ['0x0-123-4567-8901/beefbeefbeefbeef', 'shop', 2, 'yes\x1b[2J, until 6'])
    assert.ok(list.filter(e => e.type !== 'contact').every(e => e.pin), 'the PINs as before')
    assert.match(runIn(seeded, ['read', '0x0-123-4567-8901/beefbeefbeefbeef']).stdout, /them: yes, until 6/)
  })

  await test('read: in time order (a queued message of mine kept when it went out); --json says the address to answer', () => {
    const contacts = JSON.parse(fs.readFileSync(path.join(seeded, 'contacts.json'), 'utf8'))
    const shop = contacts.find(c => c.label === 'shop')
    const now = Date.now()
    messagesStore.appendContact(shop.id, { from: shop.theirNumber, content: 'answer while away', isMine: false, timestamp: now + 60_000 })
    messagesStore.appendContact(shop.id, { from: 'me', content: 'written first, went out later', isMine: true, timestamp: now + 30_000 })
    const shown = runIn(seeded, ['read', '0x0-123-4567-8901/beefbeefbeefbeef']).stdout
    assert.ok(shown.indexOf('written first') < shown.indexOf('answer while away'), shown)
    const json = JSON.parse(runIn(seeded, ['read', '0x0-123-4567-8901/beefbeefbeefbeef', '--json']).stdout)
    assert.deepStrictEqual(json.map(m => m.content).slice(-2), ['written first, went out later', 'answer while away'])
    assert.ok(json.every(m => m.address === '0x0-123-4567-8901/beefbeefbeefbeef'))
    assert.equal(json.at(-1).from, '0x0-123-4567-8901', '`from` as before')
  })

  await test('listen JSON: a public PIN message has the key approve takes, and approve takes the device code', async () => {
    const { pinMessageEvent } = await import('../src/commands/listen-report.js')
    const { resolveRequesterRef } = await import('../src/core/contact-ref.js')
    const key = 'b2305ef6381778ed' + 'cd'.repeat(24)
    const id = '0f0e0d0c-0b0a-4908-8706-050403020100'
    const event = pinMessageEvent({ pin: { type: 'lobby', value: 'd53b000000000000', label: '' }, msg: { type: 'message', content: 'hi', id }, pubKeyHex: key })
    assert.deepStrictEqual([event.sender_id, event.via, event.device, event.key], [id, 'public_pin', 'b230-5ef6', 'b2305ef6381778ed'])
    assert.match(event.id, /^[0-9a-f]{32}$/, 'the sender\'s id scoped to the PIN and device (exec-ids.mjs)')
    const direct = pinMessageEvent({ pin: { type: 'direct', value: '7f97000000000000', label: '' }, msg: { type: 'message', content: 'hi' }, pubKeyHex: key })
    assert.equal(direct.key, undefined)
    assert.match(direct.id, /^[0-9a-f-]{36}$/, 'an id of its own when the message has none')
    const threads = [{ pubKeyHex: 'b2305ef6381778ed' }, { pubKeyHex: 'aa005ef6381778ed' }]
    for (const ref of ['b230-5ef6', event.key, key, event.device.toUpperCase()]) {
      assert.equal(resolveRequesterRef(threads, ref).status, 'one', ref)
    }
    assert.equal(resolveRequesterRef(threads, 'ffff-ffff').status, 'none')
  })

  await test('exec-pending.jsonl: each message once, oldest first; a week and 1000 at most; none with ZX0_HISTORY=off', async () => {
    const journal = await import('../src/storage/exec-pending.js')
    const file = path.join(seeded, 'exec-pending.jsonl')
    fs.writeFileSync(file, JSON.stringify({ id: 'old', at: Date.now() - journal.MAX_AGE_MS - 1000, event: { id: 'old' } }) + '\nnot json\n')
    assert.deepStrictEqual(journal.list(), [])
    assert.equal(journal.add({ id: 'a', content: 'one\u2028line' }), true)
    assert.equal(journal.add({ id: 'a', content: 'again' }), false)
    assert.equal(journal.add({ id: 'b', content: 'two' }), true)
    assert.deepStrictEqual(journal.list().map(e => [e.id, e.event.content]), [['a', 'one\u2028line'], ['b', 'two']])
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /"old"|not json/, 'what was past its time is gone')
    journal.remove('a')
    assert.deepStrictEqual(journal.list().map(e => e.id), ['b'])
    for (let i = 0; i < journal.MAX_ENTRIES + 5; i++) journal.add({ id: `n${i}` })
    const ids = journal.list().map(e => e.id)
    assert.equal(ids.length, journal.MAX_ENTRIES)
    assert.equal(ids.at(-1), `n${journal.MAX_ENTRIES + 4}`)
    assert.ok(!ids.includes('b'), 'the oldest went first')
    process.env.ZX0_HISTORY = 'off'
    try {
      assert.equal(journal.add({ id: 'off' }), false)
      assert.deepStrictEqual(journal.list(), [])
    } finally {
      delete process.env.ZX0_HISTORY
    }
    fs.rmSync(file)
  })

  await test('damaged peer-secret.json: one line naming the device key, no advice to delete it', () => {
    const home = tempHome()
    assert.equal(runIn(home, ['init']).status, 0)
    fs.writeFileSync(path.join(home, 'peer-secret.json'), 'garbage\n')
    for (const args of [['send', ...ADDRESS, 'hi'], ['listen'], ['pipe', ...ADDRESS], ['queue', '--send'], ['chat', ...ADDRESS]]) {
      const r = runIn(home, args)
      assert.equal(r.status, 1, args.join(' '))
      noTrace(r)
      assert.match(out(r), /^\/\/ .*peer-secret\.json is damaged\. it holds this device's key: put back a good copy/m, out(r))
      assert.doesNotMatch(out(r), /move it away|delete|listening/, out(r))
    }
    fs.writeFileSync(path.join(home, 'peer-secret.json'), '{"secret":"abc"}')
    assert.match(out(runIn(home, ['send', ...ADDRESS, 'hi'])), /peer-secret\.json is damaged/)
    assert.equal(fs.readFileSync(path.join(home, 'peer-secret.json'), 'utf8'), '{"secret":"abc"}', 'never replaced')
  })

  await test('damaged trust.json: one line at start, exit 1, instead of everyone looking offline', () => {
    const home = tempHome()
    assert.equal(runIn(home, ['init']).status, 0)
    fs.writeFileSync(path.join(home, 'trust.json'), '{"broken')
    for (const args of [['send', ...ADDRESS, 'hi'], ['listen'], ['pipe', ...ADDRESS], ['mcp']]) {
      const r = runIn(home, args)
      assert.equal(r.status, 1, args.join(' '))
      noTrace(r)
      assert.match(out(r), /trust\.json is damaged: nobody can connect until it is fixed/, out(r))
      assert.doesNotMatch(out(r), /peer offline|queued|listening/, out(r))
    }
    assert.equal(fs.readFileSync(path.join(home, 'trust.json'), 'utf8'), '{"broken')
  })

  await test('damaged pins.json: reading does not say "nothing was changed", a change does', () => {
    const home = tempHome()
    assert.equal(runIn(home, ['init']).status, 0)
    fs.writeFileSync(path.join(home, 'pins.json'), '[{"x"')
    for (const args of [['pin', 'list'], ['whoami']]) {
      const r = runIn(home, args)
      assert.equal(r.status, 1)
      assert.match(out(r), /pins\.json is damaged\. fix it or move it away/)
    }
    assert.match(out(runIn(home, ['pin', 'new'])), /pins\.json is damaged, so nothing was changed/)
  })

  await test('setup: --home with a space is quoted; no web chat promise when web chat is off', () => {
    const parent = tempHome()
    const home = path.join(parent, 'my dir', "it's")
    const r = runIn(home, ['setup'])
    assert.equal(r.status, 0, out(r))
    if (process.platform !== 'win32') {
      assert.ok(r.stdout.includes(`mcp --home '${path.join(parent, 'my dir')}/it'\\''s'`), r.stdout)
    }
    assert.doesNotMatch(r.stdout, /web chat/)
    const json = JSON.parse(runIn(home, ['setup', '--json']).stdout)
    assert.equal(json.mcp.json.args.at(-1), home, 'the args array stays unquoted')
  })

  await test('setup --expires that a PIN cannot live by: one line, exit 1, nothing created', () => {
    const home = tempHome()
    for (const expires of ['30m', 'garbage', '0h', '53w']) {
      for (const json of [[], ['--json']]) {
        const r = runIn(home, ['setup', '--expires', expires, ...json])
        assert.equal(r.status, 1, `${expires}: ${out(r)}`)
        noTrace(r)
        assert.match(out(r), /^\/\/ --expires takes once, none, or a duration from 1h up to 52w/m, out(r))
      }
    }
    assert.equal(fs.existsSync(path.join(home, 'identity.json')), false, 'no number made for a refused setup')
    const ok = runIn(home, ['setup', '--expires', '52w', '--json'])
    assert.equal(ok.status, 0, out(ok))
    assert.equal(JSON.parse(ok.stdout).expiry, '52w')
  })

  await test('restore takes the numbered list backup prints, and full-width input', () => {
    const home = tempHome()
    assert.equal(runIn(home, ['init']).status, 0)
    const pasted = runIn(home, ['backup']).stdout.split('\n').filter(l => /^\s+\d+\./.test(l)).join(' ')
    const again = runIn(home, ['restore', ...pasted.trim().split(/\s+/)])
    assert.equal(again.status, 0, out(again))
    assert.match(again.stdout, /already set/)
    const wide = runIn(home, ['restore', '０x０-１１１-２２２２-３３３３', '--force'])
    assert.equal(wide.status, 0, out(wide))
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'identity.json'), 'utf8')).number, '0x0-111-2222-3333')
  })

  await test('queue options one at a time; --remove ""; contact add of my own address; pin info dates', () => {
    const home = tempHome()
    assert.equal(runIn(home, ['init']).status, 0)
    for (const args of [['queue', '--remove', 'abc', '--clear'], ['queue', '--send', '--clear'], ['queue', '--send', '--remove', 'x']]) {
      const r = runIn(home, args)
      assert.equal(r.status, 1, args.join(' '))
      assert.match(r.stdout, /go one at a time/)
    }
    const empty = runIn(home, ['queue', '--remove', ''])
    assert.equal(empty.status, 1)
    assert.match(empty.stdout, /--remove takes the id/)
    const me = runIn(home, ['whoami']).stdout.match(/0x0-\d{3}-\d{4}-\d{4}/)[0]
    const own = runIn(home, ['contact', 'add', me, 'abcd'])
    assert.equal(own.status, 1)
    assert.match(own.stdout, /not saved: that is your own address/)
    assert.match(runIn(home, ['contact', 'list']).stdout, /no contacts/)
    const pin = runIn(home, ['pin', 'new', '--expires', '24h']).stdout.match(/pin\s+([0-9a-f]{16})/)[1]
    const info = runIn(home, ['pin', 'info', pin]).stdout
    assert.match(info, /created\s+\d{4}-\d\d-\d\d \d\d:\d\d$/m)
    assert.match(info, /expires\s+\d{4}-\d\d-\d\d \d\d:\d\d$/m)
    assert.match(runIn(home, ['send', '--help']).stdout, /goes after --/)
  })

  await test('a lock is only removed by the process that took it; an abandoned one is taken over', () => {
    const file = path.join(seeded, 'lock-test.json')
    const lock = file + '.lock'
    // Taken over while we held it (we held it too long): our release leaves theirs alone.
    withFileLock(file, () => {
      fs.rmSync(lock, { recursive: true, force: true })
      fs.mkdirSync(lock)
      fs.writeFileSync(path.join(lock, 'owner'), 'someone else')
    })
    assert.equal(fs.readFileSync(path.join(lock, 'owner'), 'utf8'), 'someone else')
    // Left by a process that died long ago: taken at once, and gone after.
    const old = (Date.now() - 60_000) / 1000
    fs.utimesSync(lock, old, old)
    const started = Date.now()
    assert.equal(withFileLock(file, () => 'ran'), 'ran')
    assert.ok(Date.now() - started < 1000)
    assert.equal(fs.existsSync(lock), false)
  })

  await test('a lock left a moment ago (QA: mkdir pins.json.lock) is waited for, then taken over; never run without it', () => {
    const home = tempHome()
    assert.equal(runIn(home, ['init']).status, 0)
    fs.mkdirSync(path.join(home, 'pins.json.lock'))
    const started = Date.now()
    const r = runIn(home, ['pin', 'new', '-l', 'after'])
    assert.equal(r.status, 0, out(r))
    assert.ok(Date.now() - started >= 4000, 'waited until it was abandoned')
    assert.equal(fs.existsSync(path.join(home, 'pins.json.lock')), false)
    assert.ok(JSON.parse(fs.readFileSync(path.join(home, 'pins.json'), 'utf8')).some(p => p.label === 'after'))
  })

  await test('send stopped by SIGTERM / SIGHUP says it stays queued (143 / 129), with its id', async () => {
    const home = tempHome()
    assert.equal(runIn(home, ['init']).status, 0)
    const signals = process.platform === 'win32' ? [] : [['SIGTERM', 143], ['SIGHUP', 129], ['SIGINT', 130]]
    for (const [signal, code] of signals) {
      const r = await stopAfter(home, ['send', ...ADDRESS, `stopped by ${signal}`], signal)
      assert.equal(r.code, code, `${signal}: ${r.text}`)
      assert.match(r.text, /stopped\. it stays queued and goes later/, r.text)
      const queued = fs.readFileSync(path.join(home, 'queue.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
      const item = queued.find(i => i.content === `stopped by ${signal}`)
      assert.ok(item, `${signal}: still queued`)
      assert.ok(r.text.includes(`c0x0 queue --remove ${item.id.slice(0, 8)} takes it back`), r.text)
    }
    if (signals.length) {
      const q = await stopAfter(home, ['queue', '--send'], 'SIGINT')
      assert.equal(q.code, 130, q.text)
      assert.match(q.text, /stopped\. 0 sent, 3 stay queued \(c0x0 queue\)/, q.text)
    }
  })
} finally {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true })
}
console.log(`cli robustness tests: ok (${count})`)
