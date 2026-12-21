/**
 * Hardening that is not about the network protocol:
 * - a data directory or history file left open to others is closed again (storage/home.js);
 * - a proxy given as https:// is spoken to over TLS, and no other kind gets the password
 *   (relay/client.cjs);
 * - what a sender calls its file is cleaned before it is kept, shown or handed on
 *   (core/file-name.js);
 * - `send --stdin` keeps the message (and the address) out of the command line, and a running
 *   command shows only its name there (bin/c0x0.js).
 * Local hyperdht testnet and temporary homes only.
 */
import assert from 'assert'
import fs from 'fs'
import net from 'net'
import os from 'os'
import path from 'path'
import { createRequire } from 'module'
import createTestnet from 'hyperdht/testnet.js'
import { spawn, spawnSync } from 'child_process'
import { fileURLToPath } from 'url'
import { startAgent } from './mcp-client.mjs'
import { cleanFilename, cleanMimeType } from '../src/core/file-name.js'
import { Command } from 'commander'
import { processTitle } from '../src/core/process-title.js'

const require = createRequire(import.meta.url)
const CLI = fileURLToPath(new URL('../bin/c0x0.js', import.meta.url))
const root = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-hardening-'))
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const posix = process.platform !== 'win32'

let failed = 0
async function test(name, fn) {
  const t = Date.now()
  try { await fn(); console.log(`  ✓ ${name} (${Date.now() - t} ms)`) } catch (e) { failed++; console.log(`  ✗ ${name}\n    ${e.stack}`) }
}

console.log('\nhardening')

await test('a file name and type are cleaned: no folder, no control or direction characters, a plain type', () => {
  assert.strictEqual(cleanFilename('photo.png'), 'photo.png')
  assert.strictEqual(cleanFilename('../../.ssh/authorized_keys'), 'authorized_keys')
  assert.strictEqual(cleanFilename('C:\\Users\\me\\..\\evil.bat'), 'evil.bat')
  assert.strictEqual(cleanFilename('/etc/'), 'file')
  for (const empty of ['', '.', '..', '   ', '\u202e', 7, null, undefined, {}, ['a']]) assert.strictEqual(cleanFilename(empty), 'file', JSON.stringify(empty))
  // A name that would read as another one, retitle a terminal or break a line.
  assert.strictEqual(cleanFilename('photo\u202egpj.exe'), 'photogpj.exe')
  assert.strictEqual(cleanFilename('a\x1b]0;owned\x07b\x1b[31mc\r\nd\u200b.txt'), 'abc ⏎ d.txt')
  assert.strictEqual([...cleanFilename('😀'.repeat(300))].length, 255)
  assert.strictEqual(cleanFilename('日本語のファイル.pdf'), '日本語のファイル.pdf')

  assert.strictEqual(cleanMimeType('image/png'), 'image/png')
  assert.strictEqual(cleanMimeType(' Application/VND.api+json '), 'application/vnd.api+json')
  for (const bad of ['text/html; charset=utf-8', 'text/html\r\nX: y', 'image', '/png', 'a/b/c', 'text/<script>', 'x'.repeat(70) + '/y', '', 7, null, undefined, {}]) {
    assert.strictEqual(cleanMimeType(bad), null, JSON.stringify(bad))
  }
})

if (posix) {
  await test('a data directory and a history file left open to others are closed again', () => {
    const home = path.join(root, 'open-home')
    fs.mkdirSync(path.join(home, 'messages'), { recursive: true })
    fs.writeFileSync(path.join(home, 'messages', 'log.jsonl'), '{"old":1}\n')
    fs.chmodSync(home, 0o755)
    fs.chmodSync(path.join(home, 'messages'), 0o777)
    fs.chmodSync(path.join(home, 'messages', 'log.jsonl'), 0o644)
    const script = `
      const { ensurePrivateDir, appendPrivate, dataPath, DATA_DIR } = await import(${JSON.stringify(new URL('../src/storage/home.js', import.meta.url).href)})
      ensurePrivateDir(DATA_DIR)
      appendPrivate(dataPath('messages', 'log.jsonl'), '{"new":1}')
      appendPrivate(dataPath('fresh', 'log.jsonl'), '{"new":1}')
    `
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, ZX0_HOME: home } })
    assert.strictEqual(r.status, 0, r.stderr.toString())
    const mode = file => (fs.statSync(file).mode & 0o777).toString(8)
    assert.strictEqual(mode(home), '700')
    assert.strictEqual(mode(path.join(home, 'messages')), '700')
    assert.strictEqual(mode(path.join(home, 'messages', 'log.jsonl')), '600')
    assert.strictEqual(fs.readFileSync(path.join(home, 'messages', 'log.jsonl'), 'utf8'), '{"old":1}\n{"new":1}\n')
    assert.strictEqual(mode(path.join(home, 'fresh')), '700')
    assert.strictEqual(mode(path.join(home, 'fresh', 'log.jsonl')), '600')
  })

  await test('the commands close an open data directory too (init, pin new)', () => {
    const dir = path.join(root, 'cli-open')
    fs.mkdirSync(path.join(dir, '.0x0'), { recursive: true })
    fs.chmodSync(path.join(dir, '.0x0'), 0o755)
    const env = { ...process.env, HOME: dir, USERPROFILE: dir, APPDATA: dir }
    delete env.ZX0_HOME
    spawnSync(process.execPath, [CLI, 'init'], { env })
    spawnSync(process.execPath, [CLI, 'pin', 'new'], { env })
    assert.strictEqual((fs.statSync(path.join(dir, '.0x0')).mode & 0o777).toString(8), '700')
    for (const name of fs.readdirSync(path.join(dir, '.0x0'))) {
      const stat = fs.statSync(path.join(dir, '.0x0', name))
      assert.strictEqual(stat.mode & 0o077, 0, `${name} is open to others: ${(stat.mode & 0o777).toString(8)}`)
    }
  })
}

// What a proxy at 127.0.0.1 is sent first, for one connection attempt through it.
async function firstBytes(proxyUrl) {
  const { proxyAgent } = require('../src/relay/client.cjs')
  const got = []
  const server = net.createServer(socket => { socket.on('data', d => got.push(d)); socket.on('error', () => {}) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const before = { ...process.env }
  process.env.HTTPS_PROXY = proxyUrl.replace('PORT', server.address().port)
  delete process.env.https_proxy
  process.env.NO_PROXY = ''
  delete process.env.no_proxy
  try {
    const agent = proxyAgent(new URL('wss://relay.example'), 1500)
    const error = await new Promise(resolve => {
      agent.createConnection({ host: 'relay.example', port: 443 }, err => resolve(err ?? null))
      setTimeout(() => resolve(new Error('no answer')), 800)
    })
    agent.giveUp()
    await sleep(100)
    return { bytes: Buffer.concat(got), error }
  } finally {
    for (const name of ['HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy']) {
      if (before[name] === undefined) delete process.env[name]; else process.env[name] = before[name]
    }
    server.close()
  }
}

await test('a proxy given as https:// gets its user and password over TLS only; another kind gets nothing', async () => {
  const basic = Buffer.from('me:p@ss').toString('base64')
  const plain = await firstBytes('http://me:p%40ss@127.0.0.1:PORT')
  assert.match(plain.bytes.toString('latin1'), new RegExp(`^CONNECT relay\\.example:443 HTTP/1\\.1\\r\\n[\\s\\S]*Proxy-Authorization: Basic ${basic.replace(/[+/=]/g, '\\$&')}`), 'an http:// proxy is asked as before')

  const secure = await firstBytes('https://me:p%40ss@127.0.0.1:PORT')
  assert.ok(secure.bytes.length > 0, 'nothing was sent to the https:// proxy')
  assert.strictEqual(secure.bytes[0], 0x16, 'the first byte is a TLS handshake, not a request in the clear')
  assert.ok(!secure.bytes.toString('latin1').includes('CONNECT'), 'no request in the clear')
  assert.ok(!secure.bytes.toString('latin1').includes(basic), 'the password went out readable')

  const socks = await firstBytes('socks5://me:p%40ss@127.0.0.1:PORT')
  assert.strictEqual(socks.bytes.length, 0, 'something was sent to a proxy of another kind')
  assert.match(String(socks.error?.message), /http:\/\/ or https:\/\//)
})

// ── the command line ────────────────────────────────────────────────────────
const testnet = await createTestnet(3)
const netEnv = { ZX0_TEST_BOOTSTRAP: testnet.bootstrap.map(n => `${n.host}:${n.port}`).join(','), ZX0_WEB_CHAT: 'off', ZX0_PUBLIC_RELAYS: '', ZX0_RELAY: '', ZX0_PUSH: 'off' }

function cliHome(name) {
  const dir = path.join(root, name)
  fs.mkdirSync(dir, { recursive: true })
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, APPDATA: dir, ...netEnv }
  delete env.ZX0_HOME
  spawnSync(process.execPath, [CLI, 'init'], { env })
  const run = (args, input) => new Promise(resolve => {
    const proc = spawn(process.execPath, [CLI, ...args], { env })
    let stdout = ''
    let stderr = ''
    proc.stdout.on('data', d => { stdout += d })
    proc.stderr.on('data', d => { stderr += d })
    proc.on('close', code => resolve({ code, stdout, stderr }))
    proc.stdin.on('error', () => {})
    proc.stdin.end(input ?? '')
  })
  const number = spawnSync(process.execPath, [CLI, 'whoami'], { env }).stdout.toString().match(/0x0-\d{3}-\d{4}-\d{4}/)[0]
  return { dir, env, run, number }
}
const resultOf = r => JSON.parse(r.stdout.trim().split('\n').at(-1))

const sender = cliHome('sender')
const OTHER = '0x0-293-4471-0038/7f3a9c2e5b1d8460'

await test('send --stdin: the message, and the address too, come from stdin', async () => {
  const agent = await startAgent('stdin-receiver', { env: netEnv })
  try {
    const { address } = await agent.call('create_pin', { label: 'stdin' })
    const [, number, pin] = /#(0x0-[\d-]+)\/([0-9a-f]+)$/.exec(address)

    // The address as an argument, the message from stdin (one line break at the end is not part of it).
    const one = await sender.run(['send', '--json', '--stdin', address], 'from a file\nsecond line\n')
    assert.strictEqual(one.code, 0, one.stderr)
    assert.ok(['delivered', 'sent'].includes(resultOf(one).status), one.stdout)
    // Number and PIN as arguments.
    const two = await sender.run(['send', '--json', '--stdin', number, pin], '  two words  ')
    assert.ok(['delivered', 'sent'].includes(resultOf(two).status), two.stdout)
    // Nothing but the command in the arguments: the first line is the address.
    const three = await sender.run(['send', '--stdin', '--json'], `${address}\nall of it from stdin\n\nlast`)
    assert.ok(['delivered', 'sent'].includes(resultOf(three).status), three.stdout + three.stderr)

    const got = []
    for (let i = 0; i < 20 && got.length < 3; i++) got.push(...(await agent.call('wait_for_message', { timeout_seconds: 2 })).messages)
    assert.deepStrictEqual(got.map(m => m.content), ['from a file\nsecond line', '  two words  ', 'all of it from stdin\n\nlast'])
  } finally {
    await agent.stop()
  }
})

await test('send --stdin: refused like any other send, and never together with a message argument', async () => {
  const reason = async (args, input) => {
    const r = await sender.run(['send', '--json', '--stdin', ...args], input)
    assert.strictEqual(r.code, 1, r.stdout + r.stderr)
    return resultOf(r).reason
  }
  assert.strictEqual(await reason([OTHER], ''), 'empty')
  assert.strictEqual(await reason([OTHER], '\n'), 'empty')
  assert.strictEqual(await reason([OTHER], 'x'.repeat(65537)), 'too_long')
  assert.strictEqual(await reason([], `${OTHER}\n`), 'empty')
  assert.strictEqual(await reason([], ''), 'not_an_address')
  assert.strictEqual(await reason([], 'no address here\nhello'), 'not_an_address')
  assert.strictEqual(await reason([], `${sender.number}/7f3a9c2e5b1d8460\nhello`), 'own_address')
  assert.strictEqual(await reason([OTHER, 'also an argument'], 'from stdin'), 'not_an_address')
  assert.strictEqual(await reason(['0x0-293-4471-0038', '7f3a9c2e5b1d8460', 'also an argument'], 'from stdin'), 'not_an_address')
  // Without --stdin nothing changed: a missing argument is said on stderr, without a result.
  for (const args of [['send'], ['send', OTHER], ['send', '--json', OTHER]]) {
    const missing = await sender.run(args, 'ignored')
    assert.strictEqual(missing.code, 1)
    assert.strictEqual(missing.stdout, '')
    assert.match(missing.stderr, /missing required argument/)
  }
})

if (posix) {
  await test('a running command shows only its name on its command line, not the address or PIN', async () => {
    const secretPin = 'a1b2c3d4e5f60718'
    const command = pid => spawnSync('ps', ['-o', 'command=', '-p', String(pid)]).stdout.toString()
    for (const [args, expected] of [
      [['pipe', '0x0-293-4471-0038', secretPin], 'c0x0 pipe'],
      [['--home', path.join(sender.dir, '.0x0'), 'pipe', `https://0x0.contact/a#0x0-293-4471-0038/${secretPin}`], `c0x0 pipe --home`]
    ]) {
      const proc = spawn(process.execPath, [CLI, ...args], { env: sender.env, stdio: ['pipe', 'pipe', 'ignore'] })
      try {
        let shown = ''
        for (let i = 0; i < 100; i++) {
          await sleep(100)
          shown = command(proc.pid)
          if (shown.includes(expected)) break
        }
        assert.ok(shown.includes(expected), `ps shows: ${shown}`)
        assert.ok(!shown.includes(secretPin) && !shown.includes('4471'), `ps shows: ${shown}`)
        if (process.platform === 'darwin' || process.platform === 'linux') {
          assert.strictEqual(spawnSync('pgrep', ['-f', '[c]0x0 pipe']).stdout.toString().split('\n').includes(String(proc.pid)), true, 'pgrep -f still finds it by its name')
        }
      } finally {
        proc.kill('SIGKILL')
      }
    }
  })

  await test('the command line keeps the flags that say how a command runs (pkill -f "c0x0 mcp --http" finds it), not the rest', async () => {
    const secretPin = 'a1b2c3d4e5f60718'
    const number = '0x0-293-4471-0038'
    const command = pid => spawnSync('ps', ['-o', 'command=', '-p', String(pid)]).stdout.toString().trim()
    const found = (pattern, pid) => spawnSync('pgrep', ['-f', pattern]).stdout.toString().split('\n').includes(String(pid))
    const home = name => path.join(root, `title-${name}`, '.0x0')
    for (const [name, args, expected, patterns] of [
      ['http', ['mcp', '--http', '0', '--owner-approves'], 'c0x0 mcp --http 0 --owner-approves --home', ['c0x0 mcp --http', '[c]0x0 mcp']],
      ['send', ['send', '--stdin', '--json', `${number}/${secretPin}`], 'c0x0 send --stdin --json --home', ['c0x0 send --stdin']]
    ]) {
      const env = { ...sender.env, ZX0_HOME: '' }
      const proc = spawn(process.execPath, [CLI, '--home', home(name), ...args], { env, stdio: ['pipe', 'ignore', 'ignore'] })
      try {
        let shown = ''
        for (let i = 0; i < 100 && proc.exitCode === null; i++) {
          await sleep(100)
          shown = command(proc.pid)
          if (shown.startsWith(expected)) break
        }
        assert.strictEqual(shown, `${expected} ${home(name)}`)
        if (process.platform === 'darwin' || process.platform === 'linux') {
          for (const pattern of patterns) assert.strictEqual(found(pattern, proc.pid), true, `pgrep -f "${pattern}" finds: ${shown}`)
        }
      } finally {
        proc.kill('SIGKILL')
      }
    }
  })
}

await test('what is shown of a command line: an allow-list of flags, a port only when it is one, nothing else', () => {
  const secretPin = 'a1b2c3d4e5f60718'
  const number = '0x0-293-4471-0038'
  // The same shapes as bin/c0x0.js, parsed the same way.
  const title = (argv, home) => {
    const program = new Command().name('c0x0').exitOverride().configureOutput({ writeOut() {}, writeErr() {} })
    let shown = null
    program.option('--home <dir>').hook('preAction', (_, command) => { shown = processTitle(command, { home, argv }) })
    const port = value => Number(value)
    program.command('mcp').option('--safe').option('--owner-approves').option('--http [port]', '', port).option('--url <url>').option('--new-token').action(() => {})
    program.command('web').option('-p, --port <port>', '', '3000').option('--no-open').option('--lan').action(() => {})
    program.command('relay').option('--port <port>', '', port).option('--url <url>').action(() => {})
    program.command('listen').option('-p, --pin <pin>').option('--json').option('--redact').option('--exec <command>').action(() => {})
    program.command('send [a] [b] [c]').option('--json').option('--redact').option('--stdin').action(() => {})
    program.command('setup').option('-l, --label <label>').option('-e, --expires <d>').option('--once').option('--json').action(() => {})
    program.command('pin').command('revoke <pin>').action(() => {})
    program.command('restore <words...>').option('--force').action(() => {})
    program.parse(argv, { from: 'user' })
    return shown
  }
  assert.strictEqual(title(['mcp', '--http']), 'c0x0 mcp --http')
  assert.strictEqual(title(['mcp', '--http', '8790', '--safe']), 'c0x0 mcp --http 8790 --safe')
  assert.strictEqual(title(['mcp', '--safe', '--http', '--owner-approves', '--new-token']), 'c0x0 mcp --safe --http --owner-approves --new-token')
  assert.strictEqual(title(['mcp', '--http', '--url', `https://example.test/${secretPin}`]), 'c0x0 mcp --http')
  assert.strictEqual(title(['mcp', '--http=8790']), 'c0x0 mcp --http 8790')
  assert.strictEqual(title(['mcp', '--http', '0'], '/h/.0x0'), 'c0x0 mcp --http 0 --home /h/.0x0', '--home last, so "c0x0 mcp --http" is found')
  assert.strictEqual(title(['web']), 'c0x0 web', 'a default is not something typed')
  assert.strictEqual(title(['web', '--lan', '--no-open', '-p', '8080']), 'c0x0 web --lan --no-open --port 8080')
  assert.strictEqual(title(['web', '-p8080', '--lan']), 'c0x0 web --port 8080 --lan')
  // In the place of a port, anything that is not one is dropped with its flag.
  assert.strictEqual(title(['web', '--port', secretPin, '--lan']), 'c0x0 web --lan')
  assert.strictEqual(title(['web', '--port', number]), 'c0x0 web')
  assert.strictEqual(title(['web', '--port', '123456']), 'c0x0 web')
  assert.strictEqual(title(['relay', '--port', '8791', '--url', 'https://example.test/x']), 'c0x0 relay --port 8791')
  // The same letter is another flag elsewhere: listen's -p takes a PIN.
  assert.strictEqual(title(['listen', '-p', secretPin, '--json']), 'c0x0 listen --json')
  assert.strictEqual(title(['listen', '--json', '--pin', secretPin, '--exec', `echo ${number}`, '--redact']), 'c0x0 listen --json --redact')
  assert.strictEqual(title(['send', '--stdin', '--json', `${number}/${secretPin}`]), 'c0x0 send --stdin --json')
  assert.strictEqual(title(['send', number, secretPin, 'a message --lan']), 'c0x0 send')
  assert.strictEqual(title(['send', number, secretPin, '--', '--safe']), 'c0x0 send', 'a message that looks like a flag')
  // Flags that are not on the list are not shown, whatever they are.
  assert.strictEqual(title(['setup', '--label', `for ${number}`, '--once', '-e', '7d', '--json']), 'c0x0 setup --json')
  assert.strictEqual(title(['pin', 'revoke', secretPin]), 'c0x0 pin revoke')
  assert.strictEqual(title(['restore', 'one', 'two', '--force']), 'c0x0 restore')
})

await testnet.destroy()
fs.rmSync(root, { recursive: true, force: true })
console.log(failed ? `\nhardening: ${failed} failed` : '\nhardening: all passed')
process.exit(failed ? 1 : 0)
