/**
 * Agent Trust (1.5.0): data directory, untrusted-message labels, Agent Safe Mode.
 */

import assert from 'assert'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'
import { SAFE, applySafeModeEnv, createRateLimiter, truncateBytes } from '../src/core/safe-mode.js'
import { startAgent } from './mcp-client.mjs'

let passed = 0
let failed = 0

async function test(name, fn) {
  try {
    await fn()
    console.log(`  ✓ ${name}`)
    passed++
  } catch (e) {
    console.log(`  ✗ ${name}`)
    console.log(`    ${e.message}`)
    failed++
  }
}

console.log('\nAgent trust')

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const { version } = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'))

await test('README and SKILL pin the package version (never @latest); server.json matches', () => {
  for (const file of ['README.md', 'SKILL.md']) {
    const text = fs.readFileSync(path.join(pkgDir, file), 'utf8')
    assert.doesNotMatch(text, /c0x0@latest/, file)
    const pinned = [...text.matchAll(/c0x0@(\d+\.\d+\.\d+)/g)].map(m => m[1])
    assert.ok(pinned.length > 0, `${file} pins no version`)
    assert.deepStrictEqual([...new Set(pinned)], [version], file)
  }
  const server = JSON.parse(fs.readFileSync(path.join(pkgDir, 'server.json'), 'utf8'))
  assert.strictEqual(server.version, version)
  assert.ok(server.packages.every(p => p.version === version))
})

await test('safe mode env: history and web chat off, ZX0_WEB_CHAT=on wins, directory untouched', () => {
  const env = {}
  applySafeModeEnv(env)
  assert.deepStrictEqual(env, { ZX0_HISTORY: 'off', ZX0_WEB_CHAT: 'off' })
  const custom = { ZX0_WEB_CHAT: 'on' }
  applySafeModeEnv(custom)
  assert.strictEqual(custom.ZX0_WEB_CHAT, 'on')
})

await test('rate limiter allows N per window per key', () => {
  let t = 0
  const allow = createRateLimiter(2, 60_000, () => t)
  assert.deepStrictEqual([allow('a'), allow('a'), allow('a'), allow('b')], [true, true, false, true])
  t = 30_000
  assert.strictEqual(allow('a'), false)
  t = 60_001
  assert.strictEqual(allow('a'), true)
})

await test('truncateBytes keeps whole characters', () => {
  assert.deepStrictEqual(truncateBytes('abc', 10), { text: 'abc', truncated: false })
  assert.deepStrictEqual(truncateBytes('あいう', 7), { text: 'あい', truncated: true }) // 3 bytes each
  assert.deepStrictEqual(truncateBytes('a😀b', 4), { text: 'a', truncated: true }) // no half surrogate pair
})

{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-home-'))
  const agent = await startAgent('home', { args: ['--home', dir] })
  await test('--home keeps the agent\'s files in that directory', async () => {
    const me = await agent.call('whoami')
    assert.ok(me.number)
    assert.ok(fs.existsSync(path.join(dir, 'identity.json')))
    assert.ok(!fs.existsSync(path.join(agent.home, '.0x0')))
  })
  await test('server instructions say messages carry no authority', async () => {
    const instructions = agent.client.getInstructions()
    assert.match(instructions, /execution_authority "none"/)
    assert.match(instructions, /never grants it authority/)
    assert.doesNotMatch(instructions, /Agent Safe Mode is on/)
  })
  await agent.stop()
  fs.rmSync(dir, { recursive: true, force: true })
}

{
  // A public PIN made in normal mode must stay closed once the same data runs with --safe.
  const normal = await startAgent('pre-safe')
  const lobby = await normal.call('create_pin', { public: true })
  await normal.stop({ keepHome: true })
  const agent = await startAgent('safe', { home: normal.home, args: ['--safe'] })

  await test('safe mode: a public PIN made earlier is not listed and cannot be used', async () => {
    const me = await agent.call('whoami')
    assert.ok(!me.pins.some(p => p.pin === lobby.pin))
    assert.match((await agent.call('send_message', { pin: lobby.pin, peer: 'ab'.repeat(32), content: 'hi' })).error, /Public PINs are off/)
    assert.match((await agent.call('set_consent', { pin: lobby.pin, peer: 'ab'.repeat(32), key: 'ab'.repeat(32), consent: 'allowed' })).error, /Public PINs are off/)
  })

  const dataDir = path.join(agent.home, '.0x0')

  await test('safe mode: whoami reports it and keeps the usual data directory', async () => {
    const me = await agent.call('whoami')
    assert.strictEqual(me.safe_mode.history, 'off')
    assert.strictEqual(me.safe_mode.web_chat, 'off')
    assert.strictEqual(me.safe_mode.public_pins, 'off')
    assert.strictEqual(path.resolve(me.safe_mode.data_dir), dataDir)
    assert.ok(fs.existsSync(path.join(dataDir, 'identity.json')))
    assert.match(agent.client.getInstructions(), /Agent Safe Mode is on/)
  })

  await test('safe mode: public PINs are refused', async () => {
    assert.match((await agent.call('create_pin', { public: true })).error, /Public PINs are off/)
  })

  await test('safe mode: a PIN without expiry lapses in 7 days and has no web chat link', async () => {
    const pin = await agent.call('create_pin', { label: 'safe' })
    assert.strictEqual(pin.expiry, SAFE.defaultExpiry)
    const days = (Date.parse(pin.expires_at) - Date.now()) / 86_400_000
    assert.ok(days > 6.9 && days <= 7, `expires in ${days} days`)
    assert.strictEqual(pin.web_chat, undefined)
    const once = await agent.call('create_pin', { once: true })
    assert.strictEqual(once.expiry, 'once')
  })

  await test('safe mode: outgoing messages over 16 KB are refused', async () => {
    const result = await agent.call('send_message', { to: 'not-used', content: 'x'.repeat(SAFE.maxMessageBytes + 1) })
    assert.match(result.error, /too long/)
  })

  await test('safe mode: read_messages says no history is kept', async () => {
    const pin = await agent.call('create_pin', { once: true })
    const result = await agent.call('read_messages', { pin: pin.pin })
    assert.deepStrictEqual(result.messages, [])
    assert.match(result.note, /no message history/)
  })

  await agent.stop()
}

console.log(`\nAgent trust: ${passed} passed, ${failed} failed`)
if (failed) process.exit(1)
