// Names people give themselves (docs/adr/0017): rules, frames, the store, the command.
import assert from 'assert'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFileSync } from 'child_process'
import { fileURLToPath } from 'url'
import { PEER_NAME, cleanName, createNameFrame, createNameStore, deviceCode, parseNameFrame, writeName } from '../src/core/peer-name.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const read = rel => fs.readFileSync(path.join(here, rel), 'utf8')
let passed = 0
function test(name, fn) { fn(); passed++; console.log(`  ✓ ${name}`) }

console.log('\nPeer names')

test('free text up to 25 characters, trimmed; emoji and joiners allowed', () => {
  assert.strictEqual(cleanName('  Eiji  '), 'Eiji')
  assert.strictEqual(cleanName(''), '')
  assert.strictEqual(cleanName('   '), '')
  assert.strictEqual(cleanName('a'.repeat(25)), 'a'.repeat(25))
  assert.strictEqual(cleanName('a'.repeat(26)), null)
  assert.strictEqual(cleanName('えいじ 🧑‍💻 [bot]'), 'えいじ 🧑‍💻 [bot]')
  assert.strictEqual(cleanName('😀'.repeat(25)), '😀'.repeat(25)) // counted per character, not per UTF-16 unit
  assert.strictEqual(cleanName('e\u0301'), 'é')               // NFC
  assert.strictEqual(PEER_NAME.maxLength, 25)
})

test('control characters, line breaks, direction overrides and invisible characters are refused', () => {
  for (const bad of ['a\nb', 'a\rb', 'a\tb', 'a\u0000', 'a\u007f', 'a\u0085b', 'a\u2028b', 'a\u2029b',
    '\u202Eevil', 'a\u202Ab', 'a\u2066b', 'a\u2069', 'a\u200Eb', 'a\u200Fb', 'a\u061Cb', 'a\u200Bb', 'a\uFEFF', 'a\u2060b']) {
    assert.strictEqual(cleanName(bad), null, JSON.stringify(bad))
  }
  for (const bad of [null, undefined, 3, {}, ['a']]) assert.strictEqual(cleanName(bad), null)
})

test('frames: written clean, read back, anything else ignored', () => {
  assert.deepStrictEqual(JSON.parse(createNameFrame(' Eiji ')), { version: '1', type: 'name', name: 'Eiji' })
  assert.deepStrictEqual(JSON.parse(createNameFrame('a\nb')), { version: '1', type: 'name', name: '' })
  assert.strictEqual(parseNameFrame({ version: '1', type: 'name', name: 'Eiji' }), 'Eiji')
  assert.strictEqual(parseNameFrame({ version: '1', type: 'name', name: '' }), '')
  assert.strictEqual(parseNameFrame({ version: '1', type: 'name', name: 'x'.repeat(26) }), null)
  assert.strictEqual(parseNameFrame({ version: '1', type: 'name' }), null)
  assert.strictEqual(parseNameFrame({ version: '1', type: 'message', name: 'Eiji' }), null)
  const written = []
  assert.strictEqual(writeName({ write: f => written.push(f) }, 'Eiji'), true)
  assert.strictEqual(writeName({ destroyed: true, write: () => assert.fail() }, 'Eiji'), false)
  assert.strictEqual(writeName({ write: () => { throw new Error('closed') } }, 'Eiji'), false)
  assert.strictEqual(written.length, 1)
})

test('store: a name belongs to the device that sent it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-names-'))
  try {
    const store = createNameStore({ fsImpl: fs, pathImpl: path, baseDir: () => dir, max: 3 })
    const a = 'a'.repeat(64), b = 'b'.repeat(64)
    assert.strictEqual(store.get('contact:1', a), '')
    assert.strictEqual(store.apply('contact:1', a, 'Eiji'), true)
    assert.strictEqual(store.apply('contact:1', a, 'Eiji'), false)
    assert.strictEqual(store.get('contact:1', a), 'Eiji')
    assert.strictEqual(store.get('contact:1', a.slice(0, 16)), 'Eiji')
    assert.strictEqual(store.get('contact:1', b), '', 'another device does not inherit the name')
    assert.deepStrictEqual(store.entry('contact:1'), { name: 'Eiji', key: a })
    assert.strictEqual(store.apply('contact:1', b, 'Mallory'), true)
    assert.strictEqual(store.get('contact:1', a), '')
    assert.strictEqual(store.apply('contact:1', b, null), false)
    assert.strictEqual(store.apply('contact:1', b, 'x\ny'), false)
    assert.strictEqual(store.apply('contact:1', 'nope', 'x'), false)
    assert.strictEqual(store.apply('contact:1', b, ''), true, 'an empty name forgets it')
    assert.strictEqual(store.entry('contact:1'), null)
    store.apply('pin:p1:h', a, 'one'); store.apply('lobby:p1:h:aaaa', a, 'two'); store.apply('pin:p2:h', a, 'three')
    store.dropPrefix('pin:p1:')
    assert.strictEqual(store.get('pin:p1:h'), '')
    assert.strictEqual(store.get('lobby:p1:h:aaaa'), 'two')
    store.apply('contact:2', a, 'four'); store.apply('contact:3', a, 'five')
    assert.strictEqual(store.get('lobby:p1:h:aaaa'), '', 'only the newest `max` are kept')
    assert.strictEqual(fs.statSync(path.join(dir, 'peer-names.json')).mode & 0o777, 0o600)
    fs.writeFileSync(path.join(dir, 'peer-names.json'), '{ broken')
    assert.strictEqual(store.get('contact:3'), '')
    fs.writeFileSync(path.join(dir, 'peer-names.json'), JSON.stringify({ schemaVersion: 1, channels: { x: { name: 'a\u202Eb', key: a } } }))
    assert.strictEqual(store.get('x'), '', 'a stored name is checked again')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('device code: the first 8 hex characters', () => {
  assert.strictEqual(deviceCode('0123456789abcdef'.repeat(4)), '0123-4567')
  assert.strictEqual(deviceCode('xyz'), '')
  assert.strictEqual(deviceCode(null), '')
})

test('c0x0 name sets, shows and clears my name', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-name-cmd-'))
  const cli = (...args) => execFileSync(process.execPath, [path.join(here, '../bin/c0x0.js'), ...args], {
    env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, ZX0_HOME: '' }, encoding: 'utf8'
  })
  try {
    assert.match(cli('name'), /no name/)
    assert.match(cli('name', '  Eiji 🧑‍💻 '), /my_name Eiji 🧑‍💻/)
    assert.strictEqual(cli('name').trim(), 'Eiji 🧑‍💻')
    assert.throws(() => cli('name', 'a'.repeat(26)), 'too long is refused')
    assert.throws(() => cli('name', 'a\u202Eb'))
    assert.strictEqual(cli('name').trim(), 'Eiji 🧑‍💻', 'a refused name changes nothing')
    const file = JSON.parse(fs.readFileSync(path.join(home, '.0x0', 'profile.json'), 'utf8'))
    assert.deepStrictEqual(file, { schemaVersion: 1, name: 'Eiji 🧑‍💻' })
    assert.match(cli('name', '--clear'), /cleared/)
    assert.match(cli('name'), /no name/)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

if (fs.existsSync(path.join(here, '../../mobile/android/worklet'))) {
  test('the worklet and CLI share peer-name.js', () => {
    assert.strictEqual(read('../src/core/peer-name.js'), read('../../mobile/android/worklet/core/peer-name.js'))
  })
}

console.log(`\nPeer names: ${passed} passed, 0 failed`)
