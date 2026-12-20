// Setup commands when files are damaged, unreachable or raced (QA, December 2026): one `// ` line
// and exit 1 instead of a stack trace, and nothing written over.
import assert from 'assert'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawn, spawnSync } from 'child_process'
import { fileURLToPath } from 'url'

const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '../bin/c0x0.js')
const temps = []
function tempHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-setup-robust-'))
  temps.push(dir)
  return dir
}
const baseEnv = { ...process.env, ZX0_WEB_CHAT: 'off', ZX0_PUBLIC_RELAYS: '', ZX0_RELAY: '', ZX0_PUSH: 'off', ZX0_TEST_BOOTSTRAP: '127.0.0.1:9' }
const runIn = (home, args, env = {}, opts = {}) => spawnSync(process.execPath, [bin, ...args], { env: { ...baseEnv, ZX0_HOME: home, ...env }, encoding: 'utf8', ...opts })
const out = r => r.stdout + r.stderr
const noTrace = r => assert.doesNotMatch(out(r), /\n\s+at |Error:/, out(r))
const read = (home, file) => fs.readFileSync(path.join(home, file), 'utf8')

let count = 0
async function test(name, fn) {
  await fn()
  count++
  console.log(`  ✓ ${name}`)
}

try {
  await test('damaged pins.json is refused, never written over', () => {
    const home = tempHome()
    assert.equal(runIn(home, ['init']).status, 0)
    assert.equal(runIn(home, ['pin', 'new', '-l', 'second']).status, 0)
    const truncated = read(home, 'pins.json').slice(0, 120)
    fs.writeFileSync(path.join(home, 'pins.json'), truncated)
    for (const args of [['whoami'], ['pin', 'list'], ['pin', 'new', '-l', 'third'], ['renew', '-y']]) {
      const r = runIn(home, args)
      assert.equal(r.status, 1, args.join(' '))
      assert.match(out(r), /pins\.json is damaged/)
      noTrace(r)
    }
    assert.equal(read(home, 'pins.json'), truncated)
    // Valid JSON that is not a list: the same, not a TypeError.
    fs.writeFileSync(path.join(home, 'pins.json'), '{}')
    const r = runIn(home, ['pin', 'new'])
    assert.equal(r.status, 1)
    noTrace(r)
    assert.equal(read(home, 'pins.json'), '{}')
  })

  await test('damaged contacts.json is refused, never written over', () => {
    const home = tempHome()
    assert.equal(runIn(home, ['init']).status, 0)
    fs.writeFileSync(path.join(home, 'contacts.json'), '[{"id":"a",')
    for (const args of [['contact', 'list'], ['contact', 'add', '0x0-111-2222-3333', 'abcdabcdabcdabcd']]) {
      const r = runIn(home, args)
      assert.equal(r.status, 1, args.join(' '))
      assert.match(out(r), /contacts\.json is damaged/)
      noTrace(r)
    }
    fs.writeFileSync(path.join(home, 'contacts.json'), '{}')
    const r = runIn(home, ['contact', 'list'])
    assert.equal(r.status, 1)
    noTrace(r)
    assert.equal(read(home, 'contacts.json'), '{}')
  })

  await test('damaged identity.json: one line, and restore --force replaces it', () => {
    const home = tempHome()
    assert.equal(runIn(home, ['init']).status, 0)
    fs.writeFileSync(path.join(home, 'identity.json'), '{"number":')
    for (const args of [['whoami'], ['init'], ['backup'], ['setup']]) {
      const r = runIn(home, args)
      assert.equal(r.status, 1, args.join(' '))
      assert.match(out(r), /identity\.json is damaged/)
      noTrace(r)
    }
    const refused = runIn(home, ['restore', '0x0-111-2222-3333'])
    assert.equal(refused.status, 1)
    assert.match(out(refused), /--force/)
    assert.equal(read(home, 'identity.json'), '{"number":')
    const restored = runIn(home, ['restore', '0x0-111-2222-3333', '--force'])
    assert.equal(restored.status, 0, out(restored))
    assert.equal(JSON.parse(read(home, 'identity.json')).number, '0x0-111-2222-3333')
  })

  await test('damaged identity-anchor.json: one line, exit 1', () => {
    const home = tempHome()
    assert.equal(runIn(home, ['init']).status, 0)
    fs.writeFileSync(path.join(home, 'identity-anchor.json'), '{"schemaVersion":1')
    const r = runIn(home, ['whoami'])
    assert.equal(r.status, 1)
    assert.match(out(r), /identity-anchor\.json is damaged/)
    noTrace(r)
  })

  await test('home that cannot be written: one line, exit 1', () => {
    const parent = tempHome()
    const file = path.join(parent, 'file')
    fs.writeFileSync(file, '')
    const r = runIn(file, ['init'])
    assert.equal(r.status, 1)
    assert.match(out(r), /^\/\/ cannot use /m)
    noTrace(r)
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      const home = tempHome()
      assert.equal(runIn(home, ['init']).status, 0)
      fs.chmodSync(home, 0o500)
      try {
        const denied = runIn(home, ['renew', '-y'])
        assert.equal(denied.status, 1)
        assert.match(out(denied), /permission denied/)
        noTrace(denied)
      } finally {
        fs.chmodSync(home, 0o700)
      }
      // Nothing half done: the PIN is still active.
      assert.equal(JSON.parse(read(home, 'pins.json')).filter(p => p.isActive).length, 1)
    }
  })

  await test('first runs at once agree on one number', async () => {
    for (let round = 0; round < 4; round++) {
      const home = tempHome()
      const runs = await Promise.all([0, 1, 2].map(i => new Promise(resolve => {
        const child = spawn(process.execPath, [bin, i === 2 ? 'init' : 'setup', ...(i === 2 ? [] : ['--json'])], { env: { ...baseEnv, ZX0_HOME: home } })
        let text = ''
        child.stdout.on('data', d => { text += d })
        child.stderr.on('data', d => { text += d })
        child.on('close', status => resolve({ status, text }))
      })))
      const saved = JSON.parse(read(home, 'identity.json')).number
      const pins = JSON.parse(read(home, 'pins.json'))
      for (const r of runs) {
        assert.equal(r.status, 0, r.text)
        assert.doesNotMatch(r.text, /Error/, r.text)
        assert.equal(r.text.match(/0x0-\d{3}-\d{4}-\d{4}/)?.[0], saved, r.text)
        const pin = r.text.match(/"pin": "([0-9a-f]{16})"/)?.[1]
        if (pin) assert.ok(pins.some(p => p.value === pin), 'every PIN setup printed is saved')
      }
    }
  })

  await test('~ in ZX0_HOME and --home is the home directory', () => {
    const fakeHome = tempHome()
    const cwd = tempHome()
    const env = { HOME: fakeHome, USERPROFILE: fakeHome }
    assert.equal(runIn('~/agents/x', ['init'], env, { cwd }).status, 0)
    assert.ok(fs.existsSync(path.join(fakeHome, 'agents', 'x', 'identity.json')))
    const r = spawnSync(process.execPath, [bin, '--home=~/b', 'init'], { env: { ...baseEnv, ZX0_HOME: '', ...env }, cwd, encoding: 'utf8' })
    assert.equal(r.status, 0, out(r))
    assert.ok(fs.existsSync(path.join(fakeHome, 'b', 'identity.json')))
    assert.equal(fs.existsSync(path.join(cwd, '~')), false)
  })

  await test('restore: valid words that are not a number backup; any case and spacing', () => {
    const home = tempHome()
    assert.equal(runIn(home, ['init']).status, 0)
    const before = read(home, 'identity.json')
    const wrong = 'zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong'.split(' ')
    const r = runIn(home, ['restore', ...wrong, '--force'])
    assert.equal(r.status, 1)
    assert.match(out(r), /not a number or 12-word number backup/)
    noTrace(r)
    assert.equal(read(home, 'identity.json'), before)
    const words = runIn(home, ['backup']).stdout.split('\n').map(l => l.match(/^\s+\d+\.\s+(\S+)/)?.[1]).filter(Boolean)
    const loud = runIn(home, ['restore', '  ' + words.join('   ').toUpperCase() + ' '])
    assert.equal(loud.status, 0, out(loud))
    assert.match(loud.stdout, /already set/)
  })

  await test('doctor: malformed ZX0_RELAY is reported, not thrown', () => {
    const home = tempHome()
    for (const relay of ['notaurl', 'wss://127.0.0.1:9', 'http://127.0.0.1:9#abc']) {
      const r = runIn(home, ['doctor', '--json'], { ZX0_RELAY: relay })
      assert.equal(r.status, 1, relay)
      noTrace(r)
      const report = JSON.parse(r.stdout)
      assert.equal(report.result, 'relay_invalid')
      assert.equal(report.can_connect, false)
    }
  })

  await test('exit codes and wording: backup, qr, name, renew, help', () => {
    const home = tempHome()
    for (const args of [['backup'], ['qr', 'abcd']]) {
      const r = runIn(home, args)
      assert.equal(r.status, 1, args.join(' '))
      assert.match(r.stdout, /run: c0x0 init/)
    }
    assert.equal(runIn(home, ['init']).status, 0)
    const qr = runIn(home, ['qr', 'nope'])
    assert.equal(qr.status, 1)
    assert.match(qr.stdout, /pin nope not found/)
    const both = runIn(home, ['name', 'foo', '--clear'])
    assert.equal(both.status, 1)
    assert.match(runIn(home, ['--help']).stdout, /Usage: c0x0 /)
    const renewed = runIn(home, ['renew', '-y'])
    assert.equal(renewed.status, 0)
    assert.match(renewed.stdout, /c0x0 pin new/)
    assert.match(runIn(home, ['whoami']).stdout, /no active pins/)
  })
} finally {
  for (const dir of temps) {
    try { fs.chmodSync(dir, 0o700) } catch {}
    fs.rmSync(dir, { recursive: true, force: true })
  }
}
console.log(`setup robustness tests: ok (${count})`)
