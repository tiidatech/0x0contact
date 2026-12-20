/**
 * 0x0 CLI テストスイート
 * - Unit: コアロジック（ネットワーク不要）
 * - Storage: ファイルI/O（tmpdir 分離）
 * - CLI smoke: 全コマンドをサブプロセスで実行
 */

import assert from 'assert'
import fs from 'fs'
import path from 'path'
import os from 'os'
import { execSync } from 'child_process'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const CLI_DIR = path.resolve(__dirname, '..')
const CLI = `node "${path.join(CLI_DIR, 'bin/c0x0.js')}"`

// テスト用 tmpHome
const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-test-'))
const ENV = { ...process.env, HOME: TMP_HOME, USERPROFILE: TMP_HOME, APPDATA: TMP_HOME, ZX0_WEB_CHAT: 'off' }

// ─────────────────────────────────────────────
// ヘルパー
// ─────────────────────────────────────────────
let passed = 0
let failed = 0
const errors = []

function test(name, fn) {
  try {
    fn()
    console.log(`  ✓ ${name}`)
    passed++
  } catch (e) {
    console.log(`  ✗ ${name}`)
    console.log(`    ${e.message}`)
    failed++
    errors.push({ name, message: e.message })
  }
}

function section(title) {
  console.log(`\n── ${title}`)
}

function run(cmd, env = ENV) {
  return execSync(`${CLI} ${cmd}`, { env, cwd: CLI_DIR, encoding: 'utf8' })
}

// ─────────────────────────────────────────────
// 1. Unit: core/pin.js
// ─────────────────────────────────────────────
section('Unit: core/pin.js')
const { generatePin, hashPin } = await import('../src/core/pin.js')

test('generatePin() — 常に16文字（1.8.1）', () => {
  assert.strictEqual(generatePin().length, 16)
  assert.strictEqual(generatePin(4).length, 16) // 長さを渡されても短くしない
})

test('generatePin() — 16進数のみ', () => {
  for (let i = 0; i < 20; i++) {
    const p = generatePin(8)
    assert.match(p, /^[0-9a-f]+$/, `invalid chars: ${p}`)
  }
})

test('generatePin() — ランダム性（20回で重複なし）', () => {
  const pins = new Set(Array.from({ length: 20 }, () => generatePin()))
  assert(pins.size > 15, `too many duplicates: ${pins.size} unique`)
})

test('hashPin() — 確定的（同入力→同出力）', () => {
  assert.strictEqual(hashPin('a3f9'), hashPin('a3f9'))
})

test('hashPin() — 異なる入力→異なる出力', () => {
  assert.notStrictEqual(hashPin('a3f9'), hashPin('b72e'))
})

test('hashPin() — 64文字 hex', () => {
  assert.match(hashPin('test'), /^[0-9a-f]{64}$/)
})

// ─────────────────────────────────────────────
// 2. Unit: core/channel.js
// ─────────────────────────────────────────────
section('Unit: core/channel.js')
const { channelSecret } = await import('../src/core/channel.js')

test('channelSecret() — 32バイト Buffer', () => {
  const s = channelSecret('0x0-123-4567-8901', 'a3f9')
  assert(Buffer.isBuffer(s), 'not a Buffer')
  assert.strictEqual(s.length, 32)
})

test('channelSecret() — 確定的', () => {
  const a = channelSecret('0x0-123-4567-8901', 'a3f9')
  const b = channelSecret('0x0-123-4567-8901', 'a3f9')
  assert.strictEqual(a.toString('hex'), b.toString('hex'))
})

test('channelSecret() — 番号が違えば異なる', () => {
  const a = channelSecret('0x0-123-4567-8901', 'a3f9')
  const b = channelSecret('0x0-999-9999-9999', 'a3f9')
  assert.notStrictEqual(a.toString('hex'), b.toString('hex'))
})

test('channelSecret() — PINが違えば異なる', () => {
  const a = channelSecret('0x0-123-4567-8901', 'a3f9')
  const b = channelSecret('0x0-123-4567-8901', 'b72e')
  assert.notStrictEqual(a.toString('hex'), b.toString('hex'))
})

// ─────────────────────────────────────────────
// 3. Unit: core/message.js
// ─────────────────────────────────────────────
section('Unit: core/message.js')
const { createMessage, createPinMigrate, createPing, parseMessage } = await import('../src/core/message.js')
const { scheduleAt } = await import('../src/core/expiry.js')

test('createMessage() — JSON 文字列', () => {
  const raw = createMessage('hello')
  const msg = JSON.parse(raw)
  assert.strictEqual(msg.type, 'message')
  assert.strictEqual(msg.content, 'hello')
  assert.strictEqual(msg.version, '1')
  assert(typeof msg.timestamp === 'number')
})

test('createPinMigrate() — JSON 文字列', () => {
  const raw = createPinMigrate('0x0-123-4567-8901', 'newpin1')
  const msg = JSON.parse(raw)
  assert.strictEqual(msg.type, 'pin_migrate')
  assert.strictEqual(msg.newPin, 'newpin1')
  // Wire format shared with the mobile apps and rust-core: stays in the 0x0:// form.
  assert.strictEqual(msg.newUri, '0x0://0x0-123-4567-8901/newpin1')
})

section('Unit: core/uri.js (address link + legacy form)')
const uri = await import('../src/core/uri.js')
const NUM = '0x0-293-4471-0038'
// The number and PIN of an address (links also say whether they carry the public relays mark).
const np = a => a && { number: a.number, pin: a.pin }

test('formatAddress() — https://0x0.contact/a#<number>/<pin>', () => {
  assert.strictEqual(uri.formatAddress(NUM, 'c0ffee'), 'https://0x0.contact/a#0x0-293-4471-0038/c0ffee')
  assert.strictEqual(uri.buildLegacyUri(NUM, 'c0ffee'), '0x0://0x0-293-4471-0038/c0ffee')
})

test('parseAddress() — link form variants', () => {
  const want = { number: NUM, pin: 'c0ffee' }
  for (const text of [
    'https://0x0.contact/a#0x0-293-4471-0038/c0ffee',
    'https://0x0.contact/a/#0x0-293-4471-0038/c0ffee',
    'http://0x0.contact/a#0x0-293-4471-0038/c0ffee',
    'https://www.0x0.contact/a#0x0-293-4471-0038/c0ffee',
    'HTTPS://0X0.CONTACT/a#0x0-293-4471-0038/c0ffee',
    'https://0x0.contact/a#0x0-293-4471-0038%2Fc0ffee',
    'https://0x0.contact/a#%30x0-293-4471-0038/c0ffee',
    '  https://0x0.contact/a#0x0-293-4471-0038/c0ffee\n'
  ]) assert.deepStrictEqual(np(uri.parseAddress(text)), want, text)
})

test('parseAddress() — as the apps take it: full-width, upper case, spaces, dash look-alikes', () => {
  const want = { number: NUM, pin: 'c0ffee' }
  for (const text of [
    'https://0x0.contact/a#0x0-293-4471-0038/C0FFEE',
    'https://0x0.contact/a#0X0-293-4471-0038/c0ffee',
    '0X0://0X0-293-4471-0038/C0FFEE',
    'ｈｔｔｐｓ：／／０ｘ０．ｃｏｎｔａｃｔ／ａ＃０ｘ０－２９３－４４７１－００３８／ｃ０ｆｆｅｅ',
    '　0x0://0x0-293-4471-0038/c0ffee　',
    // As `c0x0 listen --json` reports `from`.
    '0x0-293-4471-0038/c0ffee',
    ' 0X0-293-4471-0038/C0FFEE '
  ]) assert.deepStrictEqual(np(uri.parseAddress(text)), want, text)
})

test('normalizeNumber() / normalizePin() — typed number and PIN', () => {
  for (const text of ['0x0-293-4471-0038', '０ｘ０－２９３－４４７１－００３８', '0X0-293-4471-0038', ' 0x0ー293ー4471ー0038 ', '293-4471-0038', '29344710038']) {
    assert.strictEqual(uri.normalizeNumber(text), NUM, text)
  }
  for (const text of ['2934471003', '0x0-293-4471-00381', 'abc']) assert.ok(!uri.NUMBER_RE.test(uri.normalizeNumber(text)), text)
  assert.strictEqual(uri.normalizePin(' C0FFEE '), 'c0ffee')
  assert.strictEqual(uri.normalizePin('ｃ０ＦＦｅｅ'), 'c0ffee')
  assert.strictEqual(uri.normalizeNumber(undefined), undefined)
})

test('parseAddress() — legacy 0x0:// form still works', () => {
  assert.deepStrictEqual(uri.parseAddress('0x0://0x0-293-4471-0038/c0ffee'), { number: NUM, pin: 'c0ffee' })
})

test('parseAddress() — rejects other hosts, paths, bad numbers/PINs, v2 invitations', () => {
  for (const text of [
    'https://evil.example/a#0x0-293-4471-0038/c0ffee',
    'https://0x0.contact.evil.example/a#0x0-293-4471-0038/c0ffee',
    'https://0x0.contact/chat#0x0-293-4471-0038/c0ffee',
    'https://0x0.contact/b#0x0-293-4471-0038/c0ffee',
    'https://0x0.contact/a/x#0x0-293-4471-0038/c0ffee',
    'https://0x0.contact:8443/a#0x0-293-4471-0038/c0ffee',
    'https://user@0x0.contact/a#0x0-293-4471-0038/c0ffee',
    'ftp://0x0.contact/a#0x0-293-4471-0038/c0ffee',
    'https://0x0.contact/a',
    'https://0x0.contact/a#0x0-293-4471-0038',
    'https://0x0.contact/a#0x0-83-1317-6614/c0ffee',
    'https://0x0.contact/a#0x0-293-4471-0038/abc',
    'https://0x0.contact/a#0x0-293-4471-0038/c0ffee/x',
    'https://0x0.contact/a#%E0%A4%A',
    '0x0://0x0-293-4471-0038/xyz!',
    '0x0://v2/bidxrj6ljpunedktn45vsl57payy2myopzaipfh7hwjwfvcm2m2a?kind=direct',
    '0x0-293-4471-0038', '', null, undefined, 42
  ]) assert.strictEqual(uri.parseAddress(text), null, String(text))
})

test('parseAddress(formatAddress()) — round trip', () => {
  assert.deepStrictEqual(uri.parseAddress(uri.formatAddress(NUM, 'a3f9')), { number: NUM, pin: 'a3f9', relays: false })
  assert.deepStrictEqual(uri.parseAddress(uri.formatAddress(NUM, 'a3f9', { relays: true })), { number: NUM, pin: 'a3f9', relays: true })
})

test('createPing() — JSON 文字列', () => {
  const msg = JSON.parse(createPing())
  assert.strictEqual(msg.type, 'ping')
})

test('parseMessage() — 正常パース', () => {
  const raw = createMessage('world')
  const msg = parseMessage(Buffer.from(raw))
  assert.strictEqual(msg.content, 'world')
  assert.strictEqual(msg.type, 'message')
})

test('parseMessage() — 不正JSON → null', () => {
  assert.strictEqual(parseMessage(Buffer.from('not json')), null)
})

test('parseMessage() — version/type なし → null', () => {
  assert.strictEqual(parseMessage(Buffer.from('{"foo":"bar"}')), null)
})

test('scheduleAt() — 24日超の期限を1msに丸めない', () => {
  const originalSetTimeout = globalThis.setTimeout
  const originalClearTimeout = globalThis.clearTimeout
  const delays = []
  globalThis.setTimeout = (_callback, delay) => {
    delays.push(delay)
    return { delay }
  }
  globalThis.clearTimeout = () => {}
  try {
    const timer = scheduleAt(Date.now() + 4 * 7 * 86_400_000, () => {})
    timer.cancel()
  } finally {
    globalThis.setTimeout = originalSetTimeout
    globalThis.clearTimeout = originalClearTimeout
  }
  assert.strictEqual(delays.length, 1)
  assert(delays[0] > 1)
  assert(delays[0] <= 2_147_000_000)
})

// ─────────────────────────────────────────────
// 4. Storage: queue.js（tmpdir で分離）
// ─────────────────────────────────────────────
section('Storage: queue.js')
const queueFile = path.join(TMP_HOME, '.0x0', 'queue.jsonl')
// os.homedir() が TMP_HOME を返すよう上書き（Node.js: HOME 環境変数を参照）
// 注: 別プロセスで実行しているため、直接importでは HOME が反映されない
// → subprocessでテスト

function runScript(script, env = ENV) {
  return execSync(`node --input-type=module`, {
    input: script,
    env,
    cwd: CLI_DIR,
    encoding: 'utf8'
  })
}

test('queue.append() — ファイル生成 & 内容確認', () => {
  const out = runScript(`
    import * as q from './src/storage/queue.js'
    const item = q.append({ type: 'contact', theirNumber: '0x0-111-2222-3333', pin: 'abcd', content: 'hello' })
    console.log(JSON.stringify(item))
  `)
  const item = JSON.parse(out.trim())
  assert.strictEqual(item.type, 'contact')
  assert.strictEqual(item.content, 'hello')
  assert(item.expiresAt > Date.now())
})

test('queue.loadAll() — 追加したアイテムが読める', () => {
  const out = runScript(`
    import * as q from './src/storage/queue.js'
    q.append({ type: 'pin', pinId: 'pin-123', content: 'test msg' })
    const items = q.loadAll()
    console.log(items.length)
  `)
  assert(parseInt(out.trim()) >= 1)
})

test('queue.remove() — 削除後は取得されない', () => {
  const out = runScript(`
    import * as q from './src/storage/queue.js'
    const item = q.append({ type: 'contact', theirNumber: 'x', pin: 'y', content: 'del-me' })
    q.remove(item.id)
    const remaining = q.loadAll().filter(i => i.id === item.id)
    console.log(remaining.length)
  `)
  assert.strictEqual(parseInt(out.trim()), 0)
})

test('queue.removeByPinId() — rotate後の旧PINキューだけ削除', () => {
  const out = runScript(`
    import * as q from './src/storage/queue.js'
    q.append({ type: 'pin', pinId: 'old-pin', pinValueHash: 'old-hash', content: 'old' })
    q.append({ type: 'pin', pinId: 'new-pin', pinValueHash: 'new-hash', content: 'keep' })
    console.log(q.removeByPinId('old-pin'))
    console.log(JSON.stringify(q.loadAll().filter(item => item.pinId === 'old-pin' || item.pinId === 'new-pin').map(item => item.content)))
  `)
  const [removed, remaining] = out.trim().split('\n')
  assert.strictEqual(parseInt(removed), 1)
  assert.deepStrictEqual(JSON.parse(remaining), ['keep'])
})

test('queue.removeByPinValueHash() — ローテーション後の新キューを保持', () => {
  const out = runScript(`
    import * as q from './src/storage/queue.js'
    q.append({ type: 'pin', pinId: 'same-pin', pinValueHash: 'old-hash', content: 'old' })
    q.append({ type: 'pin', pinId: 'same-pin', pinValueHash: 'new-hash', content: 'keep' })
    console.log(q.removeByPinValueHash('same-pin', 'old-hash'))
    console.log(JSON.stringify(q.loadAll().filter(item => item.pinId === 'same-pin').map(item => item.content)))
  `)
  const [removed, remaining] = out.trim().split('\n')
  assert.strictEqual(parseInt(removed), 1)
  assert.deepStrictEqual(JSON.parse(remaining), ['keep'])
})

test('queue.purgeExpired() — 期限切れは除外', () => {
  const out = runScript(`
    import * as q from './src/storage/queue.js'
    import fs from 'fs'
    import path from 'path'
    import os from 'os'
    // 期限切れアイテムを直接書き込む
    const file = path.join(os.homedir(), '.0x0', 'queue.jsonl')
    const expired = JSON.stringify({ id: 'expired-1', type: 'contact', content: 'old', timestamp: 0, expiresAt: 1 })
    fs.appendFileSync(file, expired + '\\n')
    q.purgeExpired()
    const items = q.loadAll().filter(i => i.id === 'expired-1')
    console.log(items.length)
  `)
  assert.strictEqual(parseInt(out.trim()), 0)
})

// ─────────────────────────────────────────────
// 5. Storage: pins.js
// ─────────────────────────────────────────────
section('Storage: pins.js')

test('pins.create() — 正常に生成される', () => {
  const out = runScript(`
    import * as p from './src/storage/pins.js'
    const pin = p.create({ value: 'a1b2c3', label: 'test', expiry: 'none', expiresAt: null })
    console.log(JSON.stringify(pin))
  `)
  const pin = JSON.parse(out.trim())
  assert.strictEqual(pin.value, 'a1b2c3')
  assert.strictEqual(pin.label, 'test')
  assert.strictEqual(pin.isActive, true)
  assert.strictEqual(pin.type, 'direct')
})

test('pins.create() — lobby type', () => {
  const out = runScript(`
    import * as p from './src/storage/pins.js'
    const pin = p.create({ value: 'lobby1', label: '', expiry: 'none', expiresAt: null, type: 'lobby' })
    console.log(pin.type)
  `)
  assert.strictEqual(out.trim(), 'lobby')
})

test('pins.getActive() — isActive: true のものだけ返す', () => {
  const out = runScript(`
    import * as p from './src/storage/pins.js'
    p.create({ value: 'active1', label: '', expiry: 'none', expiresAt: null })
    p.create({ value: 'active2', label: '', expiry: 'none', expiresAt: null })
    const active = p.getActive()
    console.log(active.filter(x => x.value === 'active1' || x.value === 'active2').length)
  `)
  assert(parseInt(out.trim()) >= 2)
})

test('pins.revoke() — 無効化後は getActive に出ない', () => {
  const out = runScript(`
    import * as p from './src/storage/pins.js'
    const pin = p.create({ value: 'revoke-me', label: '', expiry: 'none', expiresAt: null })
    p.revoke(pin.id)
    const active = p.getActive().filter(x => x.value === 'revoke-me')
    console.log(active.length)
  `)
  assert.strictEqual(parseInt(out.trim()), 0)
})

test('pins.rotate() — value が変わる', () => {
  const out = runScript(`
    import * as p from './src/storage/pins.js'
    const pin = p.create({ value: 'rotate-me', label: '', expiry: 'none', expiresAt: null })
    p.rotate(pin.id, 'new-val')
    const updated = p.findById(pin.id)
    console.log(updated.value)
  `)
  assert.strictEqual(out.trim(), 'new-val')
})

test('pins.findByValue() — 存在するPINを返す', () => {
  const out = runScript(`
    import * as p from './src/storage/pins.js'
    p.create({ value: 'findme11', label: '', expiry: 'none', expiresAt: null })
    const found = p.findByValue('findme11')
    console.log(found ? found.value : 'null')
  `)
  assert.strictEqual(out.trim(), 'findme11')
})

test('pins.expiresAt — 期限切れは getActive に出ない', () => {
  const out = runScript(`
    import * as p from './src/storage/pins.js'
    p.create({ value: 'expired2', label: '', expiry: '1h', expiresAt: 1 }) // 過去
    const active = p.getActive().filter(x => x.value === 'expired2')
    console.log(active.length)
  `)
  assert.strictEqual(parseInt(out.trim()), 0)
})

test('pins.isActive() — 期限時刻とPINローテーションを厳密に判定', () => {
  const out = runScript(`
    import * as p from './src/storage/pins.js'
    const pin = p.create({ value: 'active1', label: '', expiry: 'once', expiresAt: 100 })
    console.log(JSON.stringify({
      before: p.isActive(pin, 99),
      at: p.isActive(pin, 100),
      current: p.isCurrentActive(pin)
    }))
    p.rotate(pin.id, 'rotated1')
    console.log(p.isCurrentActive(pin))
  `)
  const [state, rotated] = out.trim().split('\n')
  assert.deepStrictEqual(JSON.parse(state), { before: true, at: false, current: false })
  assert.strictEqual(rotated, 'false')
})

// ─────────────────────────────────────────────
// 6. Storage: messages.js
// ─────────────────────────────────────────────
section('Storage: messages.js')

test('messages.append() & list() — 通常スレッド', () => {
  const out = runScript(`
    import * as m from './src/storage/messages.js'
    m.append('testpin1', { from: 'peer', content: 'hello world', isMine: false })
    m.append('testpin1', { from: 'me', content: 'reply', isMine: true })
    const msgs = m.list('testpin1')
    console.log(msgs.length + ' ' + msgs[0].content)
  `)
  const [count, first] = out.trim().split(' ')
  assert.strictEqual(parseInt(count), 2)
  assert.strictEqual(first, 'hello')
})

test('messages.append() — pubKeyHex サブスレッド', () => {
  const out = runScript(`
    import * as m from './src/storage/messages.js'
    m.append('lobbypin1', { from: 'peer', content: 'sub msg', isMine: false, pubKeyHex: 'abc123def456' })
    const msgs = m.list('lobbypin1', 100, 'abc123def456')
    console.log(msgs.length + ' ' + (msgs[0]?.content || 'none'))
  `)
  const [count, content] = out.trim().split(' ')
  assert.strictEqual(parseInt(count), 1)
  assert.strictEqual(content, 'sub')
})

test('messages.listLobbyThreads() — サブスレッド一覧', () => {
  const out = runScript(`
    import * as m from './src/storage/messages.js'
    m.append('lpin2', { from: 'p', content: 'msg1', isMine: false, pubKeyHex: 'aaa111bbb222' })
    m.append('lpin2', { from: 'p', content: 'msg2', isMine: false, pubKeyHex: 'ccc333ddd444' })
    const threads = m.listLobbyThreads('lpin2')
    console.log(threads.length)
  `)
  assert(parseInt(out.trim()) >= 2)
})

test('messages.getLatest() — 最後のメッセージを返す', () => {
  const out = runScript(`
    import * as m from './src/storage/messages.js'
    m.append('latestpin', { from: 'p', content: 'first', isMine: false })
    m.append('latestpin', { from: 'p', content: 'last', isMine: false })
    const latest = m.getLatest('latestpin')
    console.log(latest?.content)
  `)
  assert.strictEqual(out.trim(), 'last')
})

test('messages.countUnread() — 未読数カウント', () => {
  const out = runScript(`
    import * as m from './src/storage/messages.js'
    m.append('unreadpin', { from: 'p', content: 'a', isMine: false })
    m.append('unreadpin', { from: 'p', content: 'b', isMine: false })
    m.append('unreadpin', { from: 'me', content: 'c', isMine: true })
    console.log(m.countUnread('unreadpin'))
  `)
  assert.strictEqual(parseInt(out.trim()), 2)
})

// ─────────────────────────────────────────────
// 7. CLI smoke tests
// ─────────────────────────────────────────────
section('CLI smoke: init / whoami')

test('0x0 init — 初期化成功', () => {
  const out = run('init')
  assert.match(out, /0x0-\d{3}-\d{4}-\d{4}/, `output: ${out}`)
})

test('0x0 whoami — 番号が表示される', () => {
  const out = run('whoami')
  assert.match(out, /0x0-\d{3}-\d{4}-\d{4}/)
})

test('0x0 whoami — PINリストが表示される', () => {
  const out = run('whoami')
  assert.match(out, /pins?/, `output: ${out}`)
})

section('CLI smoke: setup')

test('0x0 setup --json — 未初期化でも番号とPINを発行し、default PINを作らない', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-setup-'))
  const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home }
  const first = JSON.parse(run('setup --label alice --expires 7d --json', env))
  assert.match(first.address, /^https:\/\/0x0\.contact\/a#0x0-\d{3}-\d{4}-\d{4}\/[0-9a-f]{16}$/)
  assert.strictEqual(first.legacy_address, `0x0://${first.number}/${first.pin}`)
  assert.strictEqual(first.created_number, true)
  assert.strictEqual(first.label, 'alice')
  assert.ok(first.expires_at)
  const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.ok(first.mcp.claude.endsWith(`mcp add 0x0 -- ${first.mcp.any}`) && first.mcp.any.endsWith(`@0x0contact/c0x0@${version} mcp`), first.mcp.claude)
  const second = JSON.parse(run('setup --once --json', env))
  assert.strictEqual(second.created_number, false)
  assert.strictEqual(second.number, first.number)
  const pins = JSON.parse(fs.readFileSync(path.join(home, '.0x0', 'pins.json'), 'utf8'))
  assert.deepStrictEqual(pins.map(p => p.label), ['alice', ''])
  fs.rmSync(home, { recursive: true, force: true })
})

test('setup — Node推奨バージョン判定', async () => {
  const { nodeIsRecommended } = await import('../src/commands/setup.js')
  for (const [v, ok] of [['22.23.4', true], ['22.23.3', false], ['24.13.0', false], ['24.22.1', true], ['26.12.0', false], ['27.0.0', true], ['20.19.0', false]]) {
    assert.strictEqual(nodeIsRecommended(v), ok, v)
  }
})

section('CLI smoke: pin')

test('0x0 pin new — PINが作成される', () => {
  const out = run('pin new --label smoketest')
  assert.match(out, /[0-9a-f]{4,16}/, `output: ${out}`)
})

test('0x0 pin list — 作成したPINが出る', () => {
  const out = run('pin list')
  assert.match(out, /smoketest|[0-9a-f]{4,}/, `output: ${out}`)
})

test('0x0 pin new --public — lobby PINが作成される', () => {
  const out = run('pin new --public --label publicpin')
  assert.match(out, /[0-9a-f]{4,16}/, `output: ${out}`)
})

section('CLI smoke: inbox / read / queue / requests')

test('0x0 inbox — エラーなし', () => {
  const out = run('inbox')
  assert(typeof out === 'string')
})

test('0x0 inbox --json — JSON配列を返す', () => {
  const out = run('inbox --json')
  const data = JSON.parse(out)
  assert(Array.isArray(data), 'not an array')
})

test('0x0 queue — エラーなし（empty）', () => {
  const out = run('queue')
  assert.match(out, /pending/, `output: ${out}`)
})

test('0x0 requests — エラーなし', () => {
  const out = run('requests')
  assert(typeof out === 'string')
})

test('0x0 requests — lobby PINが表示される', () => {
  const out = run('requests')
  assert.match(out, /publicpin|request|public/, `output: ${out}`)
})

section('CLI smoke: contact')

test('0x0 contact list — エラーなし', () => {
  const out = run('contact list')
  assert(typeof out === 'string')
})

test('0x0 contact add — コンタクト追加', () => {
  // 架空の番号に追加（P2P接続はしない）
  const out = run('contact add 0x0-999-1234-5678 a3f9 --label testcontact')
  assert(typeof out === 'string')
})

test('0x0 contact list — 追加したコンタクトが出る', () => {
  const out = run('contact list')
  assert.match(out, /testcontact|0x0-999/, `output: ${out}`)
})

test('0x0 contact add — https link と 0x0:// の両形式', () => {
  run(`contact add 'https://0x0.contact/a#0x0-999-1234-0001/b4c5d6' --label linkcontact`)
  run('contact add 0x0://0x0-999-1234-0002/c5d6e7 --label legacycontact')
  const out = run('contact list')
  assert.match(out, /0x0-999-1234-0001\/b4c5d6  \[linkcontact\]/, `output: ${out}`)
  assert.match(out, /0x0-999-1234-0002\/c5d6e7  \[legacycontact\]/, `output: ${out}`)
})

test('0x0 pin list — 共有リンクを表示', () => {
  const out = run('pin list')
  assert.match(out, /https:\/\/0x0\.contact\/a#0x0-\d{3}-\d{4}-\d{4}\/[0-9a-f]{4,16}/, `output: ${out}`)
})

test('0x0 send — address と追加の引数はエラー (ネットワークに触れない)', () => {
  assert.throws(() => run(`send 'https://0x0.contact/a#0x0-999-1234-0001/b4c5d6' b4c5d6 hello`), e => /usage: send/.test(e.stdout))
  assert.throws(() => run('chat 0x0-999-1234-0001'), e => /usage: chat/.test(e.stdout))
})

test('0x0 send — <number>/<pin> (as listen --json reports from) is an address', () => {
  // With a fourth argument it is refused before the network: the form was taken as an address.
  assert.throws(() => run('send 0x0-999-1234-0001/b4c5d6 b4c5d6 hello'), e => /usage: send/.test(e.stdout))
  assert.throws(() => run('send 0x0-999-1234-0001/b4c5d6 "   "'), e => e.status === 1 && /message is empty/.test(e.stdout))
})

test('0x0 send — own address, blank and too long messages are refused before anything is opened', () => {
  const me = run('whoami').match(/0x0-\d{3}-\d{4}-\d{4}/)[0]
  assert.throws(() => run(`send ${me} a3f9 hello`), e => e.status === 1 && /not sent: that is your own address/.test(e.stdout))
  assert.throws(() => run(`send 0x0-999-1234-0001 b4c5d6 '   '`), e => e.status === 1 && /not sent: the message is empty/.test(e.stdout))
  assert.throws(() => run(`send 0x0-999-1234-0001 b4c5d6 "$(printf '\\n')"`), e => e.status === 1 && /the message is empty/.test(e.stdout))
  // Over the limit in UTF-16 units yet well under Linux's 128 KiB cap on one argument or variable
  // (32,769 emoji alone would be 131,076 bytes: E2BIG there).
  const emoji = 'a'.repeat(65_000) + '😀'.repeat(269)
  assert.throws(() => execSync(`${CLI} send 0x0-999-1234-0001 b4c5d6 "$MSG"`, { env: { ...ENV, MSG: emoji }, cwd: CLI_DIR, encoding: 'utf8' }),
    e => e.status === 1 && /too long: 65538 of at most 65536 \(most emoji count as 2\)/.test(e.stdout))
})

test('0x0 contact add — full-width and upper case are taken; a bad address is refused', () => {
  run(`contact add ０ｘ０－９９９－１２３４－０００３ D7E8F9 --label widecontact`)
  assert.match(run('contact list'), /0x0-999-1234-0003\/d7e8f9  \[widecontact\]/)
  assert.throws(() => run('contact add 0x0-999-1234 d7e8f9'), e => e.status === 1 && /not saved: .* is not an address/.test(e.stdout))
})

test('0x0 queue — one line a message, uncut emoji, a plain date, time left rounded up; --remove / --clear', () => {
  runScript(`
    import fs from 'fs'
    import path from 'path'
    import os from 'os'
    import * as q from './src/storage/queue.js'
    q.removeAll()
    q.append({ type: 'contact', theirNumber: '0x0-999-1234-0001', pin: 'b4c5d6', content: 'line one\\nline two', localId: 'aaaa1111-0000-4000-8000-000000000001' })
    q.append({ type: 'contact', theirNumber: '0x0-999-1234-0001', pin: 'b4c5d6', content: 'x'.repeat(59) + '😀' + 'y', localId: 'bbbb2222-0000-4000-8000-000000000002' })
    q.append({ type: 'contact', theirNumber: '0x0-999-1234-0002', pin: 'c5d6e7', content: 'soon gone', localId: 'cccc3333-0000-4000-8000-000000000003' })
    // The last one has 30 minutes left.
    const file = path.join(os.homedir(), '.0x0', 'queue.jsonl')
    const items = fs.readFileSync(file, 'utf8').trim().split('\\n').map(l => JSON.parse(l))
    items[2].expiresAt = Date.now() + 30 * 60_000
    fs.writeFileSync(file, items.map(i => JSON.stringify(i)).join('\\n') + '\\n')
  `)
  const out = run('queue')
  assert.match(out, /aaaa1111  → 0x0-999-1234-0001 \/ b4c5d6\n +line one ⏎ line two\n/, out)
  assert.match(out, / x{59}😀…\n/, out)
  assert.doesNotMatch(out, /\uFFFD/, out)
  assert.match(out, /\d{4}-\d{2}-\d{2} \d{2}:\d{2}  \/\/ TTL: 72h remaining/, out)
  assert.match(out, /TTL: 30m remaining/, out)
  assert.match(out, /c0x0 listen/, out)

  assert.match(run('queue --remove cccc'), /removed cccc3333/)
  assert.throws(() => run('queue --remove cccc'), e => e.status === 1 && /not queued: cccc/.test(e.stdout))
  assert.doesNotMatch(run('queue'), /soon gone/)

  // Removing a contact drops what waits for it; the other contact's stays.
  runScript(`
    import * as q from './src/storage/queue.js'
    q.append({ type: 'contact', theirNumber: '0x0-999-1234-0002', pin: 'c5d6e7', content: 'to a removed contact' })
  `)
  const id = run('contact list').match(/^(\w{8})  0x0-999-1234-0002\/c5d6e7/m)[1]
  assert.match(run(`contact remove ${id}`), /removed: \w{8}, and 1 queued message\(s\) to them/)
  const after = run('queue')
  assert.doesNotMatch(after, /to a removed contact/, after)
  assert.match(after, /2 pending message/, after)

  assert.match(run('queue --clear'), /removed 2 queued message\(s\)/)
  assert.match(run('queue'), /no pending messages/)
})

section('CLI smoke: qr')

test('0x0 qr <pin> — QRコードが表示される', () => {
  // まず pin を取得
  const listOut = run('inbox --json')
  const pins = JSON.parse(listOut)
  if (pins.length === 0) {
    console.log('    (skip: no pins)')
    passed++
    return
  }
  const pin = pins[0].pin // (was .value, undefined: qr then said "not found" with exit 0 and this passed)
  const out = run(`qr ${pin}`)
  assert(out.includes(pin), 'QR output names the address')
  assert(out.length > 10, 'QR output too short')
})

section('CLI smoke: help / version')

test('0x0 --help — ヘルプが表示される', () => {
  const out = run('--help')
  assert.match(out, /Commands:/)
})

test('0x0 --version — バージョンが表示される', () => {
  const out = run('--version')
  assert.match(out, /\d+\.\d+\.\d+/)
})

// ─────────────────────────────────────────────
// 8. Identity anchor migration
// ─────────────────────────────────────────────
section('Identity anchor migration')

test('anchor — 32バイト hex、別IDは一意', () => {
  const out = runScript(`
    import fs from 'fs'
    import path from 'path'
    import os from 'os'
    import { ensureIdentityAnchor } from './src/core/identity-anchor.js'
    const aDir = fs.mkdtempSync(path.join(os.homedir(), 'anchor-a-'))
    const bDir = fs.mkdtempSync(path.join(os.homedir(), 'anchor-b-'))
    const a = ensureIdentityAnchor(aDir, { now: () => 100 })
    const b = ensureIdentityAnchor(bDir, { now: () => 200 })
    console.log(JSON.stringify({ a, b }))
  `)
  const { a, b } = JSON.parse(out.trim())
  assert.match(a.canonicalId, /^[0-9a-f]{64}$/)
  assert.match(b.canonicalId, /^[0-9a-f]{64}$/)
  assert.notStrictEqual(a.canonicalId, b.canonicalId)
  assert.strictEqual(a.revision, 1)
  assert.strictEqual(a.schemaVersion, 1)
})

test('anchor — 既存identityのlegacy migration', () => {
  const dir = path.join(TMP_HOME, '.0x0')
  const identityPath = path.join(dir, 'identity.json')
  const anchorPath = path.join(dir, 'identity-anchor.json')
  const identityBefore = fs.readFileSync(identityPath, 'utf8')
  fs.rmSync(anchorPath)

  run('whoami')

  assert(fs.existsSync(anchorPath), 'anchor was not migrated')
  const anchor = JSON.parse(fs.readFileSync(anchorPath, 'utf8'))
  assert.match(anchor.canonicalId, /^[0-9a-f]{64}$/)
  assert.strictEqual(fs.readFileSync(identityPath, 'utf8'), identityBefore)
})

test('anchor — idempotent loadで同じIDを維持', () => {
  const anchorPath = path.join(TMP_HOME, '.0x0', 'identity-anchor.json')
  const first = fs.readFileSync(anchorPath, 'utf8')
  run('whoami')
  assert.strictEqual(fs.readFileSync(anchorPath, 'utf8'), first)
})

test('anchor — concurrent creatorのlock中はpartial fileを読まない', () => {
  const dir = fs.mkdtempSync(path.join(TMP_HOME, 'anchor-lock-'))
  const lockPath = path.join(dir, 'identity-anchor.lock')
  const anchorPath = path.join(dir, 'identity-anchor.json')
  fs.writeFileSync(lockPath, '')

  const out = runScript(`
    import { ensureIdentityAnchor } from './src/core/identity-anchor.js'
    try {
      ensureIdentityAnchor(${JSON.stringify(dir)})
      console.log('unexpected-success')
    } catch (error) {
      console.log(error.code)
    }
  `)

  assert.strictEqual(out.trim(), 'IDENTITY_ANCHOR_BUSY')
  assert.strictEqual(fs.existsSync(anchorPath), false)
})

test('anchor — number renewal後も同じID', () => {
  const anchorPath = path.join(TMP_HOME, '.0x0', 'identity-anchor.json')
  const before = JSON.parse(fs.readFileSync(anchorPath, 'utf8'))
  run('renew --yes')
  const after = JSON.parse(fs.readFileSync(anchorPath, 'utf8'))
  assert.strictEqual(after.canonicalId, before.canonicalId)
  assert.strictEqual(after.revision, before.revision)
})

test('anchor — unrelated fileを変更しない', () => {
  const markerPath = path.join(TMP_HOME, '.0x0', 'unrelated-anchor-test.txt')
  fs.writeFileSync(markerPath, 'keep-me')
  run('whoami')
  assert.strictEqual(fs.readFileSync(markerPath, 'utf8'), 'keep-me')
})

test('anchor — malformed anchorはfail closedでidentityを保持', () => {
  const dir = path.join(TMP_HOME, '.0x0')
  const identityPath = path.join(dir, 'identity.json')
  const anchorPath = path.join(dir, 'identity-anchor.json')
  const identityBefore = fs.readFileSync(identityPath, 'utf8')
  fs.writeFileSync(anchorPath, JSON.stringify({ schemaVersion: 1, canonicalId: 'bad' }))

  const out = runScript(`
    import * as identityStore from './src/storage/identity.js'
    try {
      identityStore.load()
      console.log('unexpected-success')
    } catch (error) {
      console.log(error.code)
    }
  `)
  assert.strictEqual(out.trim(), 'INVALID_IDENTITY_ANCHOR')
  assert.strictEqual(fs.readFileSync(identityPath, 'utf8'), identityBefore)
  assert.strictEqual(JSON.parse(fs.readFileSync(anchorPath, 'utf8')).canonicalId, 'bad')
})

test('anchor — malformed legacy identityを上書きしない', () => {
  const corruptHome = path.join(TMP_HOME, 'corrupt-legacy-home')
  const dir = path.join(corruptHome, '.0x0')
  const identityPath = path.join(dir, 'identity.json')
  const anchorPath = path.join(dir, 'identity-anchor.json')
  const invalidIdentity = '{"number":'
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(identityPath, invalidIdentity)

  const corruptEnv = {
    ...ENV,
    HOME: corruptHome,
    USERPROFILE: corruptHome,
    APPDATA: corruptHome,
  }
  const out = runScript(`
    import * as identityStore from './src/storage/identity.js'
    const codes = []
    try {
      identityStore.load()
    } catch (error) {
      codes.push(error.code)
    }
    try {
      identityStore.save({ number: '0x0-123-4567-8901', createdAt: 1 })
    } catch (error) {
      codes.push(error.code)
    }
    console.log(codes.join(','))
  `, corruptEnv)

  assert.strictEqual(
    out.trim(),
    'INVALID_LEGACY_IDENTITY,INVALID_LEGACY_IDENTITY'
  )
  assert.strictEqual(fs.readFileSync(identityPath, 'utf8'), invalidIdentity)
  assert.strictEqual(fs.existsSync(anchorPath), false)
})

// ─────────────────────────────────────────────
// 結果サマリ
// ─────────────────────────────────────────────
console.log('\n' + '─'.repeat(50))
console.log(`結果: ${passed} passed, ${failed} failed`)

if (errors.length > 0) {
  console.log('\n失敗したテスト:')
  for (const e of errors) {
    console.log(`  ✗ ${e.name}`)
    console.log(`    ${e.message}`)
  }
}

// クリーンアップ
try { fs.rmSync(TMP_HOME, { recursive: true, force: true }) } catch {}

if (failed > 0) process.exit(1)
