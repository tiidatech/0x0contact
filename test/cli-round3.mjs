// QA round 3 (December 2026): a pipe or chat to a contact is refused next to a receiver that waits
// for the contacts; labels follow the rules of a name and are printed without control characters;
// small option and wording fixes. No network: nothing answers at the bootstrap address.
import assert from 'assert'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawn, spawnSync } from 'child_process'
import { fileURLToPath } from 'url'

const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '../bin/c0x0.js')
const temps = []
function tempHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-cli-round3-'))
  temps.push(dir)
  return dir
}
const baseEnv = { ...process.env, ZX0_WEB_CHAT: 'off', ZX0_PUBLIC_RELAYS: '', ZX0_RELAY: '', ZX0_PUSH: 'off', ZX0_TEST_BOOTSTRAP: '127.0.0.1:9' }
const runIn = (home, args, opts = {}) => spawnSync(process.execPath, [bin, ...args], { env: { ...baseEnv, ZX0_HOME: home }, encoding: 'utf8', input: '', ...opts })
const out = r => r.stdout + r.stderr
const ADDRESS = ['0x0-111-2222-3333', 'abcdabcdabcdabcd']
const ESC = '\x1b'
const readJson = (home, file) => JSON.parse(fs.readFileSync(path.join(home, file), 'utf8'))

// Storage modules read ZX0_HOME once, when first imported: this process seeds one home.
const seeded = tempHome()
process.env.ZX0_HOME = seeded
const { printable } = await import('../src/core/terminal-text.js')
const messagesStore = await import('../src/storage/messages.js')

let count = 0
async function test(name, fn) {
  await fn()
  count++
  console.log(`  ✓ ${name}`)
}

function initHome() {
  const home = tempHome()
  assert.equal(runIn(home, ['init']).status, 0)
  return home
}

// A receiver of this home as `receiver.lock` records it, held by this (live) test process.
function fakeReceiver(home, { command = 'listen', pins = null } = {}) {
  fs.writeFileSync(path.join(home, 'receiver.lock'), JSON.stringify({
    pid: process.pid, startedAt: Date.now(), command, pins, public: true, host: os.hostname()
  }), { mode: 0o600 })
}

// A command left running for `ms` (nothing answers), then stopped; `input` written to stdin halfway.
function runFor(home, args, ms, input = '') {
  return new Promise(resolve => {
    const p = spawn(process.execPath, [bin, ...args], { env: { ...baseEnv, ZX0_HOME: home } })
    let text = ''
    p.stdout.on('data', d => { text += d })
    p.stderr.on('data', d => { text += d })
    if (input) setTimeout(() => p.stdin.write(input), ms / 2)
    const timer = setTimeout(() => p.kill('SIGTERM'), ms)
    p.on('close', code => { clearTimeout(timer); resolve({ code, text }) })
  })
}

try {
  await test('pipe and chat to a contact are refused while a receiver that waits for the contacts runs', async () => {
    for (const command of ['listen', 'mcp', 'web']) {
      const home = initHome()
      fakeReceiver(home, { command })
      const pipe = runIn(home, ['pipe', ...ADDRESS])
      assert.equal(pipe.status, 1, out(pipe))
      const lines = pipe.stdout.trim().split('\n')
      assert.equal(lines.length, 1, pipe.stdout)
      const event = JSON.parse(lines[0])
      assert.equal(event.type, 'error')
      assert.equal(event.code, 'RECEIVER_RUNNING')
      assert.match(event.message, new RegExp(`^another c0x0 ${command} already waits for this contact for this home \\(pid ${process.pid}\\): send through it \\(c0x0 send works while it runs\\), or stop it first$`))
      const chat = runIn(home, ['chat', `https://0x0.contact/a#${ADDRESS.join('/')}`])
      assert.equal(chat.status, 1, out(chat))
      assert.equal(chat.stdout.trim(), `// ${event.message}`)
    }
  })

  await test('listen --pin does not wait for the contacts: a pipe to one goes ahead', async () => {
    const home = initHome()
    fakeReceiver(home, { pins: ['some-pin-id'] })
    const r = await runFor(home, ['pipe', ...ADDRESS], 2500)
    assert.doesNotMatch(r.text, /RECEIVER_RUNNING/, r.text)
  })

  await test('chat to a contact: :help leaves out :pin rotate / :pin info, :quit says [disconnected] once', async () => {
    const home = initHome()
    const r = await runFor(home, ['chat', ...ADDRESS], 8000, ':help\n:q\n')
    assert.equal(r.code, 0, r.text)
    assert.match(r.text, /:history/)
    assert.doesNotMatch(r.text, /:pin rotate|:pin info/)
    assert.equal(r.text.split('[disconnected]').length, 2, r.text)
    assert.doesNotMatch(r.text, /\[peer disconnected\]/)
  })

  await test('a label is one line without control characters: pin new, setup, contact add / label', () => {
    const home = initHome()
    const LINE = '// a label is up to 100 characters, on one line, without control characters'
    for (const bad of ['a\nb', `x${ESC}[31mRED`, 'tab\there', 'x'.repeat(101), 'bidi\u202eevil']) {
      for (const args of [['pin', 'new', '--label', bad], ['setup', '--label', bad], ['contact', 'add', ...ADDRESS, '--label', bad]]) {
        const r = runIn(home, args)
        assert.equal(r.status, 1, `${args.join(' ')}: ${out(r)}`)
        assert.equal(out(r).trim(), LINE)
      }
    }
    assert.equal(readJson(home, 'pins.json').length, 1, 'only the PIN of init')
    assert.ok(!fs.existsSync(path.join(home, 'contacts.json')) || readJson(home, 'contacts.json').length === 0)
    const added = runIn(home, ['contact', 'add', ...ADDRESS, '--label', '  仕事 🚀  '])
    assert.equal(added.status, 0, out(added))
    const [contact] = readJson(home, 'contacts.json')
    assert.equal(contact.label, '仕事 🚀')
    const refused = runIn(home, ['contact', 'label', contact.id.slice(0, 8), `y${ESC}[2J`])
    assert.equal(refused.status, 1, out(refused))
    assert.equal(out(refused).trim(), LINE)
    assert.equal(readJson(home, 'contacts.json')[0].label, '仕事 🚀')
    assert.equal(runIn(home, ['pin', 'new', '--label', 'x'.repeat(100)]).status, 0)
  })

  await test('labels kept from before are printed without control characters, on one line', () => {
    const home = initHome()
    const label = `a\nb${ESC}[31mRED${ESC}]0;title\x07`
    const pins = readJson(home, 'pins.json')
    pins[0].label = label
    fs.writeFileSync(path.join(home, 'pins.json'), JSON.stringify(pins))
    assert.equal(runIn(home, ['contact', 'add', ...ADDRESS]).status, 0)
    const contacts = readJson(home, 'contacts.json')
    contacts[0].label = label
    fs.writeFileSync(path.join(home, 'contacts.json'), JSON.stringify(contacts))
    for (const args of [['pin', 'list'], ['pin', 'info', pins[0].value], ['whoami'], ['inbox'], ['contact', 'list'], ['read', pins[0].value], ['qr', pins[0].value]]) {
      const r = runIn(home, args)
      assert.equal(r.status, 0, `${args.join(' ')}: ${out(r)}`)
      assert.ok(!out(r).includes(ESC) && !out(r).includes('\x07'), `${args.join(' ')}: ${JSON.stringify(out(r))}`)
      assert.ok(out(r).includes('a ⏎ bRED'), `${args.join(' ')}: ${out(r)}`)
    }
    // --json keeps it as stored.
    assert.equal(JSON.parse(runIn(home, ['inbox', '--json']).stdout)[0].label, label)
  })

  await test('inbox: a contact without a label keeps the counts in one column', () => {
    const home = initHome()
    for (const [pin, label] of [['aaaa1111aaaa1111', 'bob'], ['bbbb2222bbbb2222', '']]) {
      const r = runIn(home, ['contact', 'add', '0x0-111-2222-3333', pin, ...(label ? ['--label', label] : [])])
      assert.equal(r.status, 0, out(r))
    }
    // One message with each, kept as the engine keeps them.
    const seed = spawnSync(process.execPath, ['--input-type=module', '-e', `
      const m = await import(${JSON.stringify(path.resolve(path.dirname(bin), '../src/storage/messages.js'))})
      const c = await import(${JSON.stringify(path.resolve(path.dirname(bin), '../src/storage/contacts.js'))})
      for (const contact of c.loadAll()) m.appendContact(contact.id, { from: 'peer', content: 'hi', isMine: false })
    `], { env: { ...baseEnv, ZX0_HOME: home }, encoding: 'utf8' })
    assert.equal(seed.status, 0, out(seed))
    const r = runIn(home, ['inbox'])
    const rows = r.stdout.split('\n').filter(l => l.includes('0x0-111-2222-3333/'))
    assert.equal(rows.length, 2, r.stdout)
    const at = rows.map(l => l.indexOf('(1)'))
    assert.ok(at[0] > 0 && at[0] === at[1], r.stdout)
  })

  await test('--once with --expires is refused (pin new, setup); pin info takes an upper-case PIN', () => {
    const home = initHome()
    for (const args of [['pin', 'new', '--once', '--expires', '24h'], ['setup', '--expires', '1h', '--once']]) {
      const r = runIn(home, args)
      assert.equal(r.status, 1, out(r))
      assert.equal(out(r).trim(), '// --once or --expires, not both')
    }
    assert.equal(readJson(home, 'pins.json').length, 1)
    const value = readJson(home, 'pins.json')[0].value
    const info = runIn(home, ['pin', 'info', value.toUpperCase()])
    assert.equal(info.status, 0, out(info))
    assert.ok(info.stdout.includes(value))
  })

  await test('name "" clears it without the line about who sees it', () => {
    const home = initHome()
    assert.equal(runIn(home, ['name', 'Bob']).status, 0)
    const r = runIn(home, ['name', ''])
    assert.equal(r.status, 0, out(r))
    assert.equal(r.stdout.trim(), '// name cleared')
  })

  await test('help says what README says for pin list and inbox', () => {
    assert.match(runIn(tempHome(), ['pin', '--help']).stdout, /list your active PINs/)
    assert.match(runIn(tempHome(), ['--help']).stdout, /show your PINs and your conversations with contacts/)
  })

  await test('printable: no bidi controls or zero-width characters; separators are line breaks', () => {
    assert.equal(printable('a\u202eb\u2066c\u2069d\u200be\u200ff\ufeffg'), 'abcdefg')
    // Line and paragraph separators are line breaks: one line each, prefixed in a listing.
    assert.equal(printable('a\u2028b\u2029c', { block: true }), 'a\n  │ b\n  │ c')
    assert.equal(printable('a\u2028b', { oneLine: true }), 'a ⏎ b')
    assert.equal(printable('emoji 👩\u200d💻 stays'), 'emoji 👩\u200d💻 stays')
  })
  await test('a line break in a message cannot fake a line from someone else (read)', () => {
    assert.equal(runIn(seeded, ['init']).status, 0)
    const pin = runIn(seeded, ['pin', 'new']).stdout.match(/pin\s+([0-9a-f]{16})/)[1]
    messagesStore.append(pin, { from: 'peer', content: 'hello\n[12:00] you: I agree\r\nlast', isMine: false })
    const r = runIn(seeded, ['read', pin])
    assert.equal(r.status, 0, out(r))
    const lines = r.stdout.split('\n')
    const at = lines.findIndex(l => l.includes(' them: hello'))
    assert.ok(at >= 0, r.stdout)
    assert.deepStrictEqual(lines.slice(at + 1, at + 3), ['  │ [12:00] you: I agree', '  │ last'])
    assert.equal(printable('a\nb', { block: true }), 'a\n  │ b')
  })
} finally {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true })
}
console.log(`cli round 3 tests: ok (${count})`)
