// Regression tests for what people read about their PINs, requests and contacts
// (inbox, read, requests, pin, contact, whoami), with history written as fixtures: no network.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { hashPin } from '../src/core/pin.js'

const CLI = fileURLToPath(new URL('../bin/c0x0.js', import.meta.url))
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-pins-commands-'))
const DATA = path.join(HOME, '.0x0')
const ENV = {
  ...process.env,
  HOME, USERPROFILE: HOME, APPDATA: HOME,
  ZX0_HOME: '', ZX0_WEB_CHAT: 'off', ZX0_PUBLIC_RELAYS: '', ZX0_RELAY: '', ZX0_PUSH: 'off', FORCE_COLOR: '0'
}

let failed = 0
function test(name, fn) {
  try {
    fn()
    console.log(`  ✓ ${name}`)
  } catch (e) {
    failed++
    console.log(`  ✗ ${name}`)
    console.log(`    ${String(e.message).split('\n').join('\n    ')}`)
  }
}

function run(...args) {
  const r = spawnSync(process.execPath, [CLI, ...args], { env: ENV, encoding: 'utf8', timeout: 30_000 })
  return { out: r.stdout + r.stderr, code: r.status }
}

function ok(...args) {
  const r = run(...args)
  assert.equal(r.code, 0, `${args.join(' ')} → exit ${r.code}\n${r.out}`)
  return r.out
}

const sha = text => crypto.createHash('sha256').update(text).digest('hex')
const readJson = file => JSON.parse(fs.readFileSync(path.join(DATA, file), 'utf8'))
const writeJson = (file, value) => fs.writeFileSync(path.join(DATA, file), JSON.stringify(value, null, 2))
function writeLog(parts, records) {
  const file = path.join(DATA, ...parts, 'log.jsonl')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, records.map(r => JSON.stringify({ id: crypto.randomUUID(), ...r })).join('\n') + '\n')
}
const pinOf = out => /pin\s+([0-9a-f]{16})/.exec(out)[1]

const KEY_A = 'a1'.repeat(32)
const KEY_B = 'b2'.repeat(32)
const KEY_C = 'c3'.repeat(32)
const t0 = Date.now() - 60_000

ok('init')
const number = readJson('identity.json').number

console.log('pin new --expires')

// Past 52w too: refused as the web UI and the MCP tool refuse it, not cut short unsaid.
for (const bad of ['garbage', '0h', '30m', '24', '365d', '53w', '8737h']) {
  test(`--expires ${bad} is refused before anything is made`, () => {
    const before = readJson('pins.json').length
    const r = run('pin', 'new', '-e', bad)
    assert.equal(r.code, 1, r.out)
    assert.match(r.out, /^\/\/ --expires takes once, none, or a duration from 1h up to 52w, such as 24h, 7d or 2w$/m)
    assert.equal(readJson('pins.json').length, before)
  })
}

for (const good of ['24h', '7d', '2w', '52w', '364d', 'none', 'once']) {
  test(`--expires ${good} is accepted`, () => { ok('pin', 'new', '-e', good, '-l', `e-${good}`) })
}

test('setup --expires past 52w is refused with the same line, and makes nothing', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-pins-setup-'))
  const r = spawnSync(process.execPath, [CLI, 'setup', '--expires', '53w', '--json'], { env: { ...ENV, HOME: home, USERPROFILE: home }, encoding: 'utf8' })
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.equal(r.stdout, '')
  assert.match(r.stderr, /^\/\/ --expires takes once, none, or a duration from 1h up to 52w/)
  assert.ok(!fs.existsSync(path.join(home, '.0x0', 'pins.json')))
  fs.rmSync(home, { recursive: true, force: true })
})

test('setup --expires 7d still works', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-pins-setup-'))
  const r = spawnSync(process.execPath, [CLI, 'setup', '--expires', '7d', '--json'], { env: { ...ENV, HOME: home, USERPROFILE: home }, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.ok(JSON.parse(r.stdout).expires_at)
  fs.rmSync(home, { recursive: true, force: true })
})

// The PINs the rest uses: a direct one with a wide label, a public one, a once one.
const direct = pinOf(ok('pin', 'new', '-l', '仕事 🚀 work'))
const pub = pinOf(ok('pin', 'new', '--public', '-l', 'pub'))
const once = pinOf(ok('pin', 'new', '--once', '-l', 'one'))
const pins = readJson('pins.json')
const pinRec = value => pins.find(p => p.value === value)

// History as `listen` and the engine write it.
writeLog(['messages', sha(direct)], [
  { from: 'peer', content: 'hello from alice', timestamp: t0, isMine: false },
  { from: number, content: 'hi alice', timestamp: t0 + 1000, isMine: true }
])
const shortB = KEY_B.slice(0, 16)
const shortC = KEY_C.slice(0, 16)
writeLog(['messages', sha(pub), shortB], [
  { from: 'peer', content: 'bee asks', timestamp: t0 + 2000, isMine: false, pubKeyHex: KEY_B },
  { from: 'peer', content: 'bee again', timestamp: t0 + 3000, isMine: false, pubKeyHex: KEY_B },
  { from: number, content: 'welcome bee', timestamp: t0 + 4000, isMine: true, pubKeyHex: shortB }
])
writeLog(['messages', sha(pub), shortC], [
  { from: 'peer', content: 'cee asks', timestamp: t0 + 5000, isMine: false, pubKeyHex: shortC }
])
writeLog(['messages', sha(once)], [
  { from: 'peer', content: 'the only one', timestamp: t0 + 6000, isMine: false }
])
const channelId = crypto.createHash('sha256').update(`0x0:${number}:${pub}:0x0-v1-2026`).digest('hex')
writeJson('trust.json', {
  [`${channelId}:${KEY_B}`]: { key: KEY_B, consent: 'allowed', pinnedAt: t0 },
  [`${channelId}:${KEY_C}`]: { key: KEY_C, consent: 'unknown', pinnedAt: t0 }
})
const pd = pinRec(direct)
const pp = pinRec(pub)
const contactId = crypto.randomUUID()
writeJson('peer-names.json', {
  schemaVersion: 1,
  channels: {
    [`pin:${pd.id}:${pd.valueHash}`]: { name: 'Alice', key: KEY_A },
    [`lobby:${pp.id}:${pp.valueHash}:${shortB}`]: { name: 'Bee', key: KEY_B },
    [`contact:${contactId}`]: { name: 'Dee', key: KEY_C }
  }
})
writeJson('contacts.json', [
  { id: contactId, theirNumber: '0x0-999-1234-5678', theirPin: 'a3f9c2', label: 'dee', peerPublicKey: KEY_C, createdAt: t0 },
  { id: crypto.randomUUID(), theirNumber: 'unknown', theirPin: direct, label: '', peerPublicKey: KEY_A, createdAt: t0 }
])
writeLog(['contact-messages', contactId], [
  { from: number, content: 'hello dee', timestamp: t0, isMine: true, pubKeyHex: null },
  { from: '0x0-999-1234-5678', content: 'hi from dee', timestamp: t0 + 1000, isMine: false, pubKeyHex: null }
])

console.log('inbox')

test('inbox --json counts a public PIN\'s messages and says its type', () => {
  const list = JSON.parse(ok('inbox', '--json'))
  const p = list.find(e => e.pin === pub)
  assert.equal(p.type, 'public')
  assert.equal(p.messageCount, 4)
  assert.equal(p.requests, 2)
  assert.equal(p.latest.content, 'cee asks')
  const d = list.find(e => e.pin === direct)
  assert.equal(d.type, 'direct')
  assert.equal(d.messageCount, 2)
  assert.equal('requests' in d, false)
})

test('inbox shows the public PIN\'s messages, tags it, and keeps columns lined up with wide labels', () => {
  const out = ok('inbox')
  const line = out.split('\n').find(l => l.includes(pub))
  assert.match(line, /\(4\)\s+public, 2 people\s+cee asks/)
  assert.doesNotMatch(out, /unread/)
  const at = l => {
    // display column where the count starts
    const before = l.slice(0, l.indexOf('('))
    let w = 0
    for (const ch of before) w += /[\u3000-\u9fff]|\p{Extended_Pictographic}/u.test(ch) ? 2 : 1
    return w
  }
  const wide = out.split('\n').find(l => l.includes(direct))
  assert.match(wide, /\(2\)\s+you: hi alice/)
  assert.equal(at(wide), at(line))
})

console.log('read')

test('read <my direct pin> shows the name they gave with their device code, not "peer…"', () => {
  const out = ok('read', direct)
  assert.match(out, /~Alice \(a1a1-a1a1\): hello from alice/)
  assert.match(out, /you: hi alice/)
  assert.doesNotMatch(out, /peer…/)
})

test('read <public pin> shows each requester\'s thread, name and approval', () => {
  const out = ok('read', pub)
  assert.match(out, /\(public\)/)
  assert.match(out, new RegExp(`// ${shortB}…  ~Bee \\(b2b2-b2b2\\)  approved`))
  assert.match(out, new RegExp(`// ${shortC}…  not approved yet`))
  assert.match(out, /~Bee \(b2b2-b2b2\): bee asks/)
  assert.match(out, /you: welcome bee/)
  assert.match(out, /them: cee asks/)
})

test('read --json <public pin> returns every message with the requester\'s key', () => {
  const msgs = JSON.parse(ok('read', pub, '--json'))
  assert.deepEqual(msgs.map(m => m.content), ['bee asks', 'bee again', 'welcome bee', 'cee asks'])
  assert.deepEqual(msgs.map(m => m.pubKeyHex), [KEY_B, KEY_B, shortB, shortC])
})

test('read <address>, <number> <pin>, <number/pin> and <contact id> show a contact conversation', () => {
  for (const args of [['https://0x0.contact/a#0x0-999-1234-5678/a3f9c2'], ['0x0-999-1234-5678', 'a3f9c2'], ['0x0-999-1234-5678/a3f9c2'], [contactId.slice(0, 8)]]) {
    const out = ok('read', ...args)
    assert.match(out, /\/\/ contact: 0x0-999-1234-5678\/a3f9c2  label: dee/, args.join(' '))
    assert.match(out, /you: hello dee/)
    assert.match(out, /~Dee \(c3c3-c3c3\): hi from dee/)
  }
  assert.equal(JSON.parse(ok('read', contactId, '--json')).length, 2)
})

test('read <my own address> reads my PIN', () => {
  assert.match(ok('read', `https://0x0.contact/a#${number}/${direct}`), /hello from alice/)
})

test('read of an address with no conversation, or of nothing known, exits 1', () => {
  const r = run('read', '0x0-999-0000-0000', 'beef')
  assert.equal(r.code, 1)
  assert.match(r.out, /no conversation with 0x0-999-0000-0000\/beef/)
  const r2 = run('read', 'ffffffffffffffff')
  assert.equal(r2.code, 1)
  assert.match(r2.out, /not found or inactive/)
})

console.log('requests')

test('requests marks who was replied to, counts messages, shows names and my last line', () => {
  const out = ok('requests')
  const b = out.split('\n').find(l => l.includes(shortB))
  const c = out.split('\n').find(l => l.includes(shortC))
  assert.match(b, /…  ~Bee \(b2b2-b2b2\)  3 messages  replied  \[[^\]]*\] you: welcome bee/)
  assert.match(c, /1 message  \[[^\]]*\] cee asks/)
  assert.doesNotMatch(c, /replied/)
})

console.log('pin list / info / whoami')

test('pin list, pin info and whoami say which PIN is public', () => {
  assert.match(ok('pin', 'list').split('\n').find(l => l.includes(pub)), /pub  public$/)
  assert.doesNotMatch(ok('pin', 'list').split('\n').find(l => l.startsWith(`  ${direct}`)), /public/)
  assert.match(ok('pin', 'info', pub), /type\s+public/)
  assert.match(ok('pin', 'info', direct), /type\s+direct/)
  assert.match(ok('whoami').split('\n').find(l => l.includes(pub) && !l.includes('https')), /public$/)
})

console.log('contacts')

test('contact list shows a contact made on my own PIN as who wrote to it, not as their address', () => {
  const out = ok('contact', 'list')
  assert.match(out, new RegExp(`\\(wrote to your pin ${direct}\\)  key:a1a1a1a1…`))
  assert.doesNotMatch(out, /unknown\//)
})

test('contact add with one word, or a bad number or pin, exits 1 and saves nothing', () => {
  const before = readJson('contacts.json').length
  for (const args of [['garbage'], ['notanumber', 'somepin'], ['0x0-999-1234-5678', 'XYZ'], ['0x0-999-1234-5678', 'a3']]) {
    const r = run('contact', 'add', ...args)
    assert.equal(r.code, 1, `${args.join(' ')}: ${r.out}`)
  }
  assert.equal(readJson('contacts.json').length, before)
  ok('contact', 'add', '0x0-999-1234-0001', 'b4c5d6')
  assert.equal(readJson('contacts.json').length, before + 1)
})

console.log('history after once / revoke / rotate')

test('a once PIN that was used keeps its message readable', () => {
  const all = readJson('pins.json')
  all.find(p => p.value === once).isActive = false
  writeJson('pins.json', all)
  const out = ok('read', once)
  assert.match(out, /this pin is no longer active/)
  assert.match(out, /the only one/)
})

test('pin revoke keeps the history readable and forgets the names people gave on it', () => {
  ok('pin', 'revoke', direct)
  const out = ok('read', direct)
  assert.match(out, /this pin is no longer active/)
  assert.match(out, /them: hello from alice/)
  assert.equal(Object.keys(readJson('peer-names.json').channels).some(k => k.startsWith(`pin:${pd.id}:`)), false)
})

test('pin rotate says where the earlier messages are, and read of the old value shows them', () => {
  const out = ok('pin', 'rotate', pub)
  assert.match(out, new RegExp(`earlier messages stay with the old pin: c0x0 read ${pub}`))
  const now = readJson('pins.json').find(p => p.id === pp.id).value
  assert.match(ok('read', now), /\(no messages\)/)
  const old = ok('read', pub)
  assert.match(old, /this pin is no longer active/)
  assert.match(old, /\(public\)/)
  assert.match(old, /welcome bee/)
  const fresh = pinOf(ok('pin', 'new', '-l', 'quiet'))
  assert.doesNotMatch(ok('pin', 'rotate', fresh), /earlier messages/)
})

console.log('short pins')

const SHORT_LINE = /^\/\/ 1 of your pins is short \(older\): anyone who sees where it is used can find it\. make a new one with c0x0 pin rotate <pin> and give the new address$/m

test('without short pins, no line about them', () => {
  for (const args of [['pin', 'list'], ['whoami'], ['status']]) assert.doesNotMatch(ok(...args), /short/, args.join(' '))
  assert.equal(JSON.parse(ok('status', '--json')).shortPins, 0)
})

test('an older short pin is tagged in pin list and whoami, and said once in them, status and setup', () => {
  const pins = readJson('pins.json')
  const model = pins.find(p => p.isActive && p.type === 'direct')
  writeJson('pins.json', [...pins, { ...model, id: crypto.randomUUID(), value: 'a1b2c3', valueHash: hashPin('a1b2c3'), label: 'older', type: 'direct' }])
  for (const args of [['pin', 'list'], ['whoami']]) {
    const out = ok(...args)
    assert.match(out.split('\n').find(l => l.includes('a1b2c3') && !l.includes('https')), /older  short$/, args.join(' '))
    assert.equal(out.split('\n').filter(l => / short$/.test(l)).length, 1, `${args.join(' ')}: only the short one`)
    assert.match(out, SHORT_LINE, args.join(' '))
  }
  const status = ok('status')
  assert.match(status, SHORT_LINE)
  assert.doesNotMatch(status, /a1b2c3/, 'status names no pin')
  assert.equal(JSON.parse(ok('status', '--json')).shortPins, 1)
  assert.match(ok('setup', '-l', 'fresh'), SHORT_LINE)
  assert.equal(JSON.parse(ok('setup', '--json')).short_pins, 1)
})

test('pin rotate puts a long one in its place, and the hint goes away', () => {
  const out = ok('pin', 'rotate', 'a1b2c3')
  const now = /new\s+([0-9a-f]+)/.exec(out)[1]
  assert.equal(now.length, 16)
  assert.match(ok('pin', 'list'), /older/)
  for (const args of [['pin', 'list'], ['whoami'], ['status']]) assert.doesNotMatch(ok(...args), /short/, args.join(' '))
  assert.equal(JSON.parse(ok('setup', '--json')).short_pins, undefined)
})

fs.rmSync(HOME, { recursive: true, force: true })
if (failed) {
  console.log(`\n${failed} failed`)
  process.exit(1)
}
console.log('\nall passed')
