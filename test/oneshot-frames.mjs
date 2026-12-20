/**
 * `c0x0 listen`, `chat` and `pipe` speak the frames the web UI and MCP engine speak: they say
 * hello and send my name once the other device was let in (before anything queued), keep the name
 * and push capability the other side sends under the same chat keys as the engine (docs/adr/0017,
 * 0011), ACK messages and keep a resend once (0010), `chat`/`pipe` send what `c0x0 send` left in
 * the queue for that contact and take it out only on its ACK, and on a public PIN a requester
 * denied in `0x0 web` gets nothing (0013). Local hyperdht testnet.
 */
import assert from 'assert'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { randomUUID } from 'crypto'
import { spawn, spawnSync } from 'child_process'
import { fileURLToPath } from 'url'
import Hyperswarm from 'hyperswarm'
import createTestnet from 'hyperdht/testnet.js'
import { channelSecret } from '../src/core/channel.js'
import { createAck, createHello } from '../src/core/legacy-ack.js'
import { createMessage } from '../src/core/message.js'
import { createPushCapFrame } from '../src/core/push-cap.js'
import { createNameFrame } from '../src/core/peer-name.js'
import { createProof, pinProof } from '../src/core/pin-proof.js'
import { startAgent } from './mcp-client.mjs'

const CLI = fileURLToPath(new URL('../bin/c0x0.js', import.meta.url))
const root = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-oneshot-'))
const testnet = await createTestnet(3)
const env = { ZX0_TEST_BOOTSTRAP: testnet.bootstrap.map(n => `${n.host}:${n.port}`).join(','), ZX0_WEB_CHAT: 'off', ZX0_HOME: '' }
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
async function ok(agent, tool, args) {
  const result = await agent.call(tool, args)
  if (result.error) throw new Error(`${tool}: ${result.error}`)
  return result
}

// A CLI user with its own HOME, initialized, with `name` set when given.
function cliUser(who, name) {
  const home = path.join(root, who)
  fs.mkdirSync(home, { recursive: true })
  const options = { env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, ...env } }
  const run = (...args) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { ...options, encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`c0x0 ${args.join(' ')}: ${r.stdout}${r.stderr}`)
    return r.stdout
  }
  run('init')
  if (name) run('name', name)
  const data = path.join(home, '.0x0')
  const json = file => { try { return JSON.parse(fs.readFileSync(path.join(data, file), 'utf8')) } catch { return null } }
  // A long-running command: its output so far, and a way to stop it.
  const start = (...args) => {
    const proc = spawn(process.execPath, [CLI, ...args], options)
    let out = ''
    for (const stream of [proc.stdout, proc.stderr]) stream.on('data', d => { out += d })
    const stop = () => { if (proc.exitCode === null) proc.kill() }
    cleanup.push(stop)
    return { proc, out: () => out, stop }
  }
  return { home, data, run, json, start }
}

// An MCP agent with its own HOME, named with `c0x0 name` first.
async function namedAgent(who, name) {
  const user = cliUser(who, name)
  const agent = await startAgent(who, { home: user.home, env })
  cleanup.push(() => agent.stop({ keepHome: true }))
  return agent
}

// A phone as the app behaves (mobile/android/worklet): says hello and gives its name on connect,
// shares its capability only once the other side said hello, ACKs messages and keeps every frame.
// By default it listens at an address of its own; `client` dials one instead (my PIN).
// `dropFirst`: the first message is not ACKed, the connection is closed instead. `older`: a
// version without hello and receipts. `later`: join() is called by the test (its key is known first).
// `proof`: pinProof of the address, sent first as 0x0 does (a new device on a 16-character PIN must).
async function phone(topic, { name, cap, client = false, dropFirst = false, older = false, later = false, say = [], proof } = {}) {
  const swarm = new Hyperswarm({ bootstrap: testnet.bootstrap })
  const frames = []
  const conns = []
  let dropped = false
  let closed = 0
  swarm.on('connection', conn => {
    conns.push(conn)
    conn.on('error', () => {})
    conn.on('close', () => { closed++ })
    if (proof) conn.write(createProof(proof, conn))
    if (!older) conn.write(createHello())
    if (name) conn.write(createNameFrame(name))
    for (const content of say) conn.write(createMessage(content, randomUUID()))
    let shared = false
    conn.on('data', data => {
      let frame
      try { frame = JSON.parse(data.toString()) } catch { return }
      if (frame.type === 'proof') return // each side's goes first
      frames.push(frame)
      if (frame.type === 'hello' && cap && !older && !shared) {
        shared = true
        conn.write(createPushCapFrame(cap))
      }
      if (frame.type === 'message' && frame.id && !older) {
        if (dropFirst && !dropped) {
          dropped = true
          conn.destroy()
          return
        }
        conn.write(createAck(frame.id))
      }
    })
  })
  const join = async () => {
    const discovery = swarm.join(topic, client ? { server: false, client: true } : { server: true, client: false })
    if (!client) return discovery.flushed()
    // Hyperswarm looks once, then after 10 minutes: on a slow machine the other side may not be
    // announced yet, so look again until connected, as the app and the CLI do.
    const again = setInterval(() => { if (!conns.length) discovery.refresh({ client: true, server: false }).catch(() => {}) }, 2_000)
    again.unref()
    cleanup.push(() => clearInterval(again))
  }
  if (!later) await join()
  cleanup.push(() => swarm.destroy())
  return {
    frames,
    join,
    key: swarm.keyPair.publicKey.toString('hex'),
    connected: () => conns.length,
    closed: () => closed,
    write: frame => conns.filter(c => !c.destroyed).at(-1)?.write(frame),
    acks: id => frames.filter(f => f.type === 'ack' && f.id === id).length
  }
}

// Every file under `dir`, read as text (to show that something was not kept anywhere).
function allText(dir) {
  if (!fs.existsSync(dir)) return ''
  return fs.readdirSync(dir, { withFileTypes: true }).map(e => {
    const p = path.join(dir, e.name)
    return e.isDirectory() ? allText(p) : fs.readFileSync(p, 'utf8')
  }).join('\n')
}

const addressOf = out => out.match(/https?:\S+#0x0-[^\s]+/)?.[0]
const CAP = `0x0push3.${'1'.repeat(64)}.${'2'.repeat(64)}`

console.log('\nlisten, chat and pipe: names, push capabilities and the queue (local testnet)')

try {
  await test('listen sends my name, keeps and shows the name of who writes to my PIN', async () => {
    const listener = cliUser('listener', 'listen side')
    const address = addressOf(listener.run('pin', 'new'))
    assert.ok(address, 'pin new printed an address')
    const listen = listener.start('listen')
    await until(() => listen.out().includes('listening on'), 'listen to start', 10_000)
    const bot = await namedAgent('listen-bot', 'deploy bot')
    const sent = await ok(bot, 'send_message', { to: address, content: 'hello listener', wait_seconds: 30 })
    assert.ok(['delivered', 'sent'].includes(sent.status), JSON.stringify(sent))
    await until(() => listen.out().includes('hello listener'), 'the message in listen', 20_000)
    const line = listen.out().split('\n').find(l => l.includes('hello listener'))
    assert.match(line, /\] ~deploy bot \([0-9a-f]{4}-[0-9a-f]{4}\): hello listener/)
    const names = Object.entries(listener.json('peer-names.json')?.channels ?? {})
    assert.strictEqual(names.length, 1)
    assert.match(names[0][0], /^pin:[^:]+:[^:]+$/)
    assert.strictEqual(names[0][1].name, 'deploy bot')
    // The agent kept the listener's name for its contact.
    const botNames = () => Object.entries(JSON.parse(fs.readFileSync(path.join(bot.home, '.0x0', 'peer-names.json'), 'utf8')).channels)
    await until(() => { try { return botNames().some(([k, v]) => k.startsWith('contact:') && v.name === 'listen side') } catch { return false } }, 'the agent to keep the listener\'s name', 10_000)
    listen.stop()
  })

  await test('chat sends my name to an MCP agent and shows the agent\'s name', async () => {
    const agent = await namedAgent('chat-bot', 'helper bot')
    const { address } = await ok(agent, 'create_pin', {})
    const chatter = cliUser('chatter', 'chat side')
    const chat = chatter.start('chat', address)
    const waiting = ok(agent, 'wait_for_message', { timeout_seconds: 60 })
    await until(() => chat.out().includes('~helper bot ('), 'chat to connect and show the agent\'s name')
    chat.proc.stdin.write('hi from chat\n')
    const got = (await waiting).messages.find(m => m.content === 'hi from chat')
    assert.ok(got, 'the message arrived')
    assert.strictEqual(got.sender.claimed_name, 'chat side')
    await ok(agent, 'send_message', { ...got.reply_with, content: 'back to chat', wait_seconds: 10 })
    await until(() => chat.out().includes('back to chat'), 'the reply in chat', 15_000)
    assert.match(chat.out().split('\n').find(l => l.includes('back to chat')), /… ~helper bot \([0-9a-f]{4}-[0-9a-f]{4}\): .*back to chat/)
    const contact = chatter.json('contacts.json').find(c => address.endsWith(`${c.theirNumber}/${c.theirPin}`))
    assert.ok(contact, 'chat saved the contact')
    assert.strictEqual(chatter.json('peer-names.json').channels[`contact:${contact.id}`]?.name, 'helper bot')
    chat.stop()
  })

  await test('chat says hello and sends the queue after my name; a queued message leaves the queue only on its ACK; it keeps the phone\'s capability', async () => {
    const number = '0x0-123-4567-8901'
    const pin = 'abcd1234'
    // The first connection closes before the ACK: the message must stay queued and go again.
    const online = await phone(channelSecret(number, pin), { name: 'my phone', cap: CAP, dropFirst: true })
    const chatter = cliUser('queue-chatter', 'queue side')
    const item = { id: randomUUID(), type: 'contact', pinId: null, pinValueHash: null, theirNumber: number, pin, content: 'left while away', timestamp: Date.now() - 60_000, expiresAt: Date.now() + 3_600_000 }
    const other = { ...item, id: randomUUID(), pin: 'ffff0000', content: 'for someone else' }
    fs.writeFileSync(path.join(chatter.data, 'queue.jsonl'), [item, other].map(i => JSON.stringify(i)).join('\n') + '\n', { mode: 0o600 })
    const chat = chatter.start('chat', number, pin)
    const queue = () => fs.readFileSync(path.join(chatter.data, 'queue.jsonl'), 'utf8')
    await until(() => online.closed() >= 1, 'the phone to close the first connection without an ACK')
    assert.ok(queue().includes(item.id), 'still queued: ' + queue())
    assert.ok(!chat.out().includes('left while away'), 'not shown as sent yet')
    const helloAt = online.frames.findIndex(f => f.type === 'hello')
    const nameAt = online.frames.findIndex(f => f.type === 'name')
    const messageAt = online.frames.findIndex(f => f.type === 'message')
    assert.ok(helloAt >= 0 && helloAt < nameAt && nameAt < messageAt, JSON.stringify(online.frames))
    assert.strictEqual(online.frames[nameAt].name, 'queue side')
    // On the next connection it goes again, with the same id, and the ACK takes it out.
    await until(() => !queue().includes(item.id), 'the ACK to take it out of the queue')
    assert.ok(queue().includes(other.id), queue())
    assert.deepStrictEqual(online.frames.filter(f => f.type === 'message').map(f => [f.id, f.content]), [[item.id, 'left while away'], [item.id, 'left while away']])
    await until(() => chat.out().includes('left while away') && chat.out().includes('~my phone ('), 'the queued line and the phone\'s name in chat', 10_000)
    assert.strictEqual(chat.out().split('left while away').length, 2, 'shown as sent once')
    const contact = chatter.json('contacts.json').find(c => c.theirNumber === number && c.theirPin === pin)
    assert.ok(contact)
    await until(() => chatter.json('push-caps.json')?.channels?.[`contact:${contact.id}`], 'the capability to be kept', 10_000)
    const kept = chatter.json('push-caps.json').channels[`contact:${contact.id}`]
    assert.strictEqual(typeof kept === 'string' ? kept : kept.cap, CAP)
    assert.strictEqual(chatter.json('peer-names.json').channels[`contact:${contact.id}`]?.name, 'my phone')
    chat.stop()
  })

  await test('chat and pipe ACK a phone\'s message and keep a resend once', async () => {
    for (const command of ['chat', 'pipe']) {
      const number = command === 'chat' ? '0x0-123-4567-8902' : '0x0-123-4567-8903'
      const pin = 'abcd1234'
      const p = await phone(channelSecret(number, pin), { name: `${command} phone` })
      const user = cliUser(`${command}-acks`, `${command} side`)
      const run = user.start(command, number, pin)
      await until(() => p.frames.some(f => f.type === 'name'), `${command} to connect`)
      const id = randomUUID()
      p.write(createMessage(`hi ${command}`, id))
      await until(() => p.acks(id) === 1, `${command} to ACK the message`)
      // Their ACK was lost, say: the phone sends it again, with the same id.
      p.write(createMessage(`hi ${command}`, id))
      await until(() => p.acks(id) === 2, `${command} to ACK the resend too`)
      await sleep(300)
      if (command === 'chat') {
        assert.strictEqual(run.out().split(`hi ${command}`).length, 2, run.out())
      } else {
        const got = run.out().split('\n').filter(l => l.startsWith('{')).map(l => JSON.parse(l)).filter(e => e.type === 'message')
        assert.deepStrictEqual(got.map(e => e.content), [`hi ${command}`])
      }
      const contact = user.json('contacts.json').find(c => c.theirNumber === number)
      assert.deepStrictEqual(user.json('seen-legacy.json')?.channels?.[`contact:${contact.id}`], [id])
      run.stop()
    }
  })

  await test('pipe: a phone of an older version (no hello, no ACK) gets the queued message once, counted as sent after the wait for hello', async () => {
    const number = '0x0-123-4567-8904'
    const pin = 'abcd1234'
    const p = await phone(channelSecret(number, pin), { name: 'old phone', older: true })
    const piper = cliUser('old-piper', 'pipe side')
    const item = { id: randomUUID(), type: 'contact', pinId: null, pinValueHash: null, theirNumber: number, pin, content: 'for an older phone', timestamp: Date.now() - 1000, expiresAt: Date.now() + 3_600_000 }
    fs.writeFileSync(path.join(piper.data, 'queue.jsonl'), JSON.stringify(item) + '\n', { mode: 0o600 })
    const pipe = piper.start('pipe', number, pin)
    const lines = () => pipe.out().split('\n').filter(l => l.startsWith('{')).map(l => JSON.parse(l))
    await until(() => p.frames.some(f => f.type === 'message'), 'the queued message at the phone')
    await until(() => lines().some(e => e.type === 'sent' && e.queued), 'the message to count as sent', 10_000)
    assert.strictEqual(fs.readFileSync(path.join(piper.data, 'queue.jsonl'), 'utf8'), '')
    assert.strictEqual(p.frames.filter(f => f.type === 'message').length, 1)
    pipe.stop()
  })

  await test('chat on my own PIN shows who wrote by their device and keeps it as peer; :help and :quit say each thing once', async () => {
    const owner = cliUser('own-pin-chat', 'owner side')
    const [number, pin] = addressOf(owner.run('pin', 'new')).split('#')[1].split('/')
    const chat = owner.start('chat', number, pin)
    await until(() => chat.out().includes(':help'), 'chat to start', 10_000)
    const p = await phone(channelSecret(number, pin), { name: 'pocket', client: true, say: ['own pin hello'], proof: pinProof(number, pin) })
    await until(() => chat.out().includes('own pin hello'), 'the message in chat')
    const line = chat.out().split('\n').find(l => l.includes('own pin hello'))
    // QA round 3: it showed my own number as the sender.
    assert.match(line, /\] ~pocket \([0-9a-f]{4}-[0-9a-f]{4}\): own pin hello/)
    assert.ok(!line.includes(number.slice(0, 12)), line)
    const kept = allText(path.join(owner.data, 'messages')).split('\n').filter(l => l.includes('own pin hello')).map(l => JSON.parse(l))
    assert.deepStrictEqual(kept.map(m => [m.from, m.isMine]), [['peer', false]])
    chat.proc.stdin.write(':help\n')
    await until(() => chat.out().includes(':quit / :q'), 'the help')
    assert.ok(chat.out().includes(':pin rotate'), 'my own PIN can be rotated from here')
    assert.ok(p.connected())
    chat.proc.stdin.write(':q\n')
    await new Promise(resolve => chat.proc.once('exit', resolve))
    assert.strictEqual(chat.out().split('[disconnected]').length, 2, chat.out())
    assert.ok(!chat.out().includes('[peer disconnected]'), chat.out())
  })

  await test('listen says hello, so a phone shares its capability; it ACKs messages and keeps a resend once', async () => {
    const listener = cliUser('listen-phone', 'listen side')
    const [number, pin] = addressOf(listener.run('pin', 'new')).split('#')[1].split('/')
    const listen = listener.start('listen')
    await until(() => listen.out().includes('listening on'), 'listen to start', 10_000)
    const p = await phone(channelSecret(number, pin), { name: 'pocket', cap: CAP, client: true, proof: pinProof(number, pin) })
    await until(() => p.frames.some(f => f.type === 'name'), 'listen to let the phone in')
    const helloAt = p.frames.findIndex(f => f.type === 'hello')
    assert.ok(helloAt >= 0 && helloAt < p.frames.findIndex(f => f.type === 'name'), JSON.stringify(p.frames))
    const channelOf = file => Object.entries(listener.json(file)?.channels ?? {}).find(([k]) => k.startsWith('pin:'))
    await until(() => channelOf('push-caps.json'), 'the capability to be kept', 10_000)
    const kept = channelOf('push-caps.json')[1]
    assert.strictEqual(typeof kept === 'string' ? kept : kept.cap, CAP)
    const id = randomUUID()
    p.write(createMessage('just once', id))
    await until(() => p.acks(id) === 1, 'listen to ACK the message')
    p.write(createMessage('just once', id))
    await until(() => p.acks(id) === 2, 'listen to ACK the resend too')
    await sleep(300)
    assert.strictEqual(listen.out().split('just once').length, 2, listen.out())
    assert.strictEqual(allText(path.join(listener.data, 'messages')).split('just once').length, 2)
    listen.stop()
  })

  await test('listen: a requester denied on my public PIN gets nothing, and nothing from it is kept', async () => {
    const listener = cliUser('lobby-listener', 'lobby side')
    const [number, pin] = addressOf(listener.run('pin', 'new', '--public')).split('#')[1].split('/')
    const topic = channelSecret(number, pin)
    const denied = await phone(topic, { name: 'unwanted', client: true, later: true, say: ['should not be kept'] })
    // Denied in `0x0 web` earlier: its own channel on the public PIN, as the engine keeps it.
    fs.writeFileSync(path.join(listener.data, 'trust.json'), JSON.stringify({ [`${topic.toString('hex')}:${denied.key}`]: { denied: [denied.key] } }), { mode: 0o600 })
    const listen = listener.start('listen')
    await until(() => listen.out().includes('listening on'), 'listen to start', 10_000)
    // Someone not decided about yet is let in, so the PIN works.
    const welcome = await phone(topic, { name: 'welcome', client: true, say: ['hello there'] })
    await until(() => listen.out().includes('hello there'), 'the welcome requester\'s message')
    assert.ok(welcome.frames.some(f => f.type === 'hello') && welcome.frames.some(f => f.type === 'name' && f.name === 'lobby side'), JSON.stringify(welcome.frames))
    await denied.join()
    await until(() => denied.connected() >= 1 && denied.closed() >= 1, 'the denied requester to be closed')
    await sleep(1000)
    assert.deepStrictEqual(denied.frames, [])
    assert.ok(!listen.out().includes('should not be kept'), listen.out())
    const kept = allText(listener.data)
    assert.ok(!kept.includes('should not be kept') && !kept.includes('unwanted'), 'nothing from it is kept')
    assert.ok(!(listener.json('contacts.json') ?? []).some(c => c.peerPublicKey === denied.key))
    assert.ok(kept.includes('hello there') && kept.includes('welcome'))
    listen.stop()
  })

  await test('pipe sends my name and tells claimed_name; it sends the queue too', async () => {
    const agent = await namedAgent('pipe-bot', 'pipe bot')
    const { address } = await ok(agent, 'create_pin', {})
    const piper = cliUser('piper', 'pipe side')
    const [number, pin] = address.split('#')[1].split('/')
    const item = { id: randomUUID(), type: 'contact', pinId: null, pinValueHash: null, theirNumber: number, pin, content: 'queued for pipe', timestamp: Date.now() - 1000, expiresAt: Date.now() + 3_600_000 }
    fs.writeFileSync(path.join(piper.data, 'queue.jsonl'), JSON.stringify(item) + '\n', { mode: 0o600 })
    const waiting = ok(agent, 'wait_for_message', { timeout_seconds: 60 })
    const pipe = piper.start('pipe', address)
    const lines = () => pipe.out().split('\n').filter(l => l.startsWith('{')).map(l => JSON.parse(l))
    await until(() => lines().some(e => e.type === 'connected'), 'pipe to connect')
    assert.ok(!('claimed_name' in lines().find(e => e.type === 'connected')), 'no name known yet')
    await until(() => lines().some(e => e.type === 'sent' && e.queued && e.content === 'queued for pipe'), 'the queued message to be sent', 10_000)
    const got = (await waiting).messages.find(m => m.content === 'queued for pipe')
    assert.ok(got, 'the queued message arrived')
    assert.strictEqual(got.sender.claimed_name, 'pipe side')
    await ok(agent, 'send_message', { ...got.reply_with, content: 'back to pipe', wait_seconds: 10 })
    await until(() => lines().some(e => e.type === 'message' && e.content === 'back to pipe'), 'the reply in pipe', 15_000)
    assert.strictEqual(lines().find(e => e.type === 'message').claimed_name, 'pipe bot')
    assert.strictEqual(fs.readFileSync(path.join(piper.data, 'queue.jsonl'), 'utf8'), '')
    pipe.stop()
  })
} finally {
  for (const fn of cleanup.reverse()) await Promise.resolve(fn()).catch(() => {})
  await testnet.destroy()
  fs.rmSync(root, { recursive: true, force: true })
}
console.log(failed ? `\n${failed} failed` : '\nlisten, chat and pipe frames: ok')
process.exit(failed ? 1 : 0)
