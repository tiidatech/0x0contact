/**
 * Public relays (ADR 0016): 0x0 over Nostr relays when UDP does not work. Local stand-ins for
 * relays, honest and not: one that forwards nothing, one that changes, repeats and floods.
 */
import assert from 'assert'
import crypto from 'crypto'
import fs from 'fs'
import http from 'http'
import os from 'os'
import path from 'path'
import { WebSocketServer } from 'ws'
import { spawn, spawnSync } from 'child_process'
import { fileURLToPath } from 'url'
import createTestnet from 'hyperdht/testnet.js'
import { startAgent } from './mcp-client.mjs'
import { PublicSwarm, Pipe, seal, unseal } from '../src/public-relays/swarm.js'
import { checkUrl, Relay } from '../src/public-relays/nostr.js'
import { parseAddress, formatAddress } from '../src/core/uri.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
let failed = 0
async function test(name, fn) {
  const t = Date.now()
  try { await fn(); console.log(`  ✓ ${name} (${Date.now() - t} ms)`) } catch (e) { failed++; console.log(`  ✗ ${name}\n    ${e.stack}`) }
}
async function within(promise, what, ms) {
  let timer
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out: ${what}`)), ms) })
  try { return await Promise.race([promise, late]) } finally { clearTimeout(timer) }
}
async function until(check, what, ms = 20_000) {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await sleep(25)
  }
}

// A relay on this machine. mode: 'honest'; 'silent' (takes everything, passes on nothing); 'evil'
// (passes on changed copies first, then the real one twice, and junk to every inbox it knows).
async function fakeRelay(mode = 'honest', { before } = {}) {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise(resolve => wss.once('listening', resolve))
  const subs = new Map() // socket -> Map(id -> inbox)
  const stats = { events: 0, reqs: 0, sockets: 0 }
  const deliver = (e) => {
    const to = e.tags?.find(t => t[0] === 'p')?.[1]
    for (const [socket, ids] of subs) for (const [id, inbox] of ids) if (inbox === to) socket.send(JSON.stringify(['EVENT', id, e]))
  }
  wss.on('connection', (socket) => {
    stats.sockets++
    const ids = new Map()
    subs.set(socket, ids)
    socket.on('close', () => subs.delete(socket))
    socket.on('message', (data) => {
      const m = JSON.parse(data)
      if (m[0] === 'REQ') { stats.reqs++; ids.set(m[1], m[2]['#p'][0]); socket.send(JSON.stringify(['EOSE', m[1]])) }
      if (m[0] === 'CLOSE') ids.delete(m[1])
      if (m[0] !== 'EVENT') return
      const e = m[1]
      stats.events++
      socket.send(JSON.stringify(['OK', e.id, true, '']))
      if (mode === 'silent') return
      for (const forged of before?.(e) ?? []) deliver(forged)
      if (mode === 'evil') {
        const bytes = Buffer.from(e.content, 'base64')
        bytes[20] ^= 1
        deliver({ ...e, content: bytes.toString('base64') }) // changed, same id
        deliver({ ...e, content: crypto.randomBytes(300).toString('base64') })
        deliver({ ...e, content: 'x'.repeat(100_000) })
        deliver({ ...e, content: 12 })
      }
      deliver(e)
      if (mode === 'evil') setTimeout(() => deliver(e), 200) // again, later
    })
  })
  return { url: `ws://127.0.0.1:${wss.address().port}`, stats, subs, deliver, close: () => new Promise(resolve => { for (const c of wss.clients) c.terminate(); wss.close(resolve) }) }
}

// Two swarms on the same relays, one listening on a topic and one dialling it.
async function pair(relays, { proof = (c, r) => r() } = {}) {
  const topic = crypto.randomBytes(32)
  const a = new PublicSwarm({ seed: crypto.randomBytes(32), relays, prepare: proof, own: true })
  const b = new PublicSwarm({ seed: crypto.randomBytes(32), relays, prepare: proof })
  const got = { a: [], b: [] }
  a.on('connection', c => got.a.push(c))
  b.on('connection', c => got.b.push(c))
  await a.join(topic, { server: true, client: true }).flushed()
  b.join(topic, { server: true, client: true }) // as chat does
  await until(() => got.a.length && got.b.length, 'a connection')
  return { a, b, got, topic, destroy: () => Promise.all([a.destroy(), b.destroy()]) }
}

async function talk(from, to, bytes) {
  const data = crypto.randomBytes(bytes)
  const chunks = []
  to.on('data', d => chunks.push(d))
  from.write(data)
  await until(() => Buffer.concat(chunks).length >= bytes, `${bytes} bytes`)
  assert.ok(Buffer.concat(chunks).equals(data))
}

console.log('public relays')

await test('only wss://, or ws:// on this machine', () => {
  assert.equal(checkUrl('wss://nos.lol'), 'wss://nos.lol/')
  assert.equal(checkUrl('ws://127.0.0.1:7000'), 'ws://127.0.0.1:7000/')
  assert.equal(checkUrl('ws://nos.lol'), null)
  assert.equal(checkUrl('https://nos.lol'), null)
  assert.equal(checkUrl('wss://user:pw@nos.lol'), null)
  assert.equal(checkUrl('not a url'), null)
})

await test('sealed frames: changed, foreign or moved ones are refused', () => {
  const key = crypto.randomBytes(32)
  const to = 'a'.repeat(64)
  const text = seal(key, to, { n: 3 }, Buffer.from('hi'))
  assert.deepEqual(unseal(key, to, text).head, { n: 3 })
  assert.equal(unseal(key, to, text).data.toString(), 'hi')
  assert.equal(unseal(key, 'b'.repeat(64), text), null)
  assert.equal(unseal(crypto.randomBytes(32), to, text), null)
  const bytes = Buffer.from(text, 'base64')
  bytes[15] ^= 1
  assert.equal(unseal(key, to, bytes.toString('base64')), null)
  assert.equal(unseal(key, to, 'x'.repeat(100_000)), null)
  assert.equal(unseal(key, to, 42), null)
  assert.equal(unseal(key, to, seal(key, to, [1, 2])), null)
  for (const other of [text + '\n', text + '====', ' ' + text]) assert.equal(unseal(key, to, other), null) // one spelling only
})

await test('a peer that writes faster than relays take it waits, and nothing grows without end', async () => {
  const pipe = new Pipe(() => {}) // nothing ever comes back
  let done = 0
  for (let i = 0; i < 200; i++) pipe.stream.write(crypto.randomBytes(24 * 1024), () => done++)
  await sleep(500)
  assert.ok(pipe.queue.length <= 64 + 1, `queue ${pipe.queue.length}`)
  assert.ok(pipe.unacked.size <= 16)
  pipe.stream.destroy()
})

await test('frames out of order, twice or far ahead', async () => {
  const sent = []
  const p = new Pipe(() => {})
  const q = new Pipe((head, data) => sent.push({ head, data: data ?? Buffer.alloc(0) }))
  q.stream.write(Buffer.from('a'.repeat(30_000)))
  q.stream.write(Buffer.from('b'.repeat(30_000)))
  await until(() => sent.length >= 3, 'frames')
  const got = []
  p.stream.on('data', d => got.push(d))
  p.receive({ head: { n: 1_000_000, a: 0 }, data: Buffer.from('junk') })
  p.receive({ head: { n: -1, a: 'x' }, data: Buffer.from('junk') })
  for (const f of [...sent].reverse()) p.receive(f)
  for (const f of sent) p.receive(f)
  await until(() => Buffer.concat(got).length >= 60_000, 'all of it')
  assert.equal(Buffer.concat(got).toString(), 'a'.repeat(30_000) + 'b'.repeat(30_000))
  assert.ok(p.early.size === 0)
  p.stream.destroy()
  q.stream.destroy()
})

await test('frames that come early: at most a window of them, and a bounded number of bytes', () => {
  const p = new Pipe(() => {})
  for (let n = 1; n < 100; n++) p.receive({ head: { n, a: 0 }, data: crypto.randomBytes(24 * 1024) })
  assert.ok(p.early.size <= 16, `${p.early.size} kept`)
  assert.ok(p.earlyBytes <= 512 * 1024)
  p.receive({ head: { n: 0, a: 0 }, data: Buffer.from('x') })
  assert.equal(p.early.size, 0)
  assert.equal(p.earlyBytes, 0)
  p.stream.destroy()
})

await test('all places taken by open connections: the quietest one makes room', () => {
  const s = new PublicSwarm({ seed: crypto.randomBytes(32), relays: [], own: true })
  const guests = new Map()
  const closed = []
  const old = Date.now() - 60_000
  for (let i = 0; i < 16; i++) guests.set(`g${i}`, { opened: true, since: old, pipe: { heard: old + i, stream: { destroy: () => closed.push(i) } } })
  assert.equal(s._room(guests), true)
  assert.deepEqual(closed, [0])
  assert.equal(guests.size, 15)
  s.destroy()
})

await test('a relay that says we send too much gets nothing from us for a while', async () => {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise(resolve => wss.once('listening', resolve))
  let events = 0
  wss.on('connection', socket => socket.on('message', raw => {
    const m = JSON.parse(raw)
    if (m[0] === 'EVENT') { events++; socket.send(JSON.stringify(['OK', m[1].id, false, 'rate-limited: slow down'])) }
  }))
  const relay = new Relay(`ws://127.0.0.1:${wss.address().port}`)
  await until(() => relay.ready, 'the relay')
  assert.equal(relay.send({ id: 'a' }), true)
  await until(() => events === 1 && relay.quietUntil > Date.now(), 'the refusal')
  assert.equal(relay.send({ id: 'b' }), false)
  assert.ok(relay.quietUntil - Date.now() > 25_000)
  relay.close()
  for (const c of wss.clients) c.terminate()
  wss.close()
})

await test('a relay that ends our subscription is asked again', async () => {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise(resolve => wss.once('listening', resolve))
  let reqs = 0
  wss.on('connection', socket => socket.on('message', raw => {
    const m = JSON.parse(raw)
    if (m[0] !== 'REQ') return
    socket.send(JSON.stringify(++reqs === 1 ? ['CLOSED', m[1], 'error: too many subscriptions'] : ['EOSE', m[1]]))
  }))
  const relay = new Relay(`ws://127.0.0.1:${wss.address().port}`)
  const heard = relay.listen('a'.repeat(64), () => {})
  await until(() => reqs === 1, 'the first request')
  await within(heard, 'asked again after 20 s', 30_000)
  assert.equal(reqs, 2)
  relay.close()
  for (const c of wss.clients) c.terminate()
  wss.close()
})

await test('two peers talk over two relays; the same Noise keys as the usual way', async () => {
  const r1 = await fakeRelay()
  const r2 = await fakeRelay()
  const { a, b, got, destroy } = await pair([r1.url, r2.url])
  assert.ok(got.b[0].remotePublicKey.equals(a.keyPair.publicKey))
  assert.ok(got.a[0].remotePublicKey.equals(b.keyPair.publicKey))
  await talk(got.b[0], got.a[0], 200)
  await talk(got.a[0], got.b[0], 300_000)
  await destroy()
  await Promise.all([r1.close(), r2.close()])
})

await test('one relay passes on nothing: the other carries it', async () => {
  const silent = await fakeRelay('silent')
  const honest = await fakeRelay()
  const { got, destroy } = await pair([silent.url, honest.url])
  await talk(got.b[0], got.a[0], 100_000)
  assert.ok(silent.stats.events > 0)
  await destroy()
  await Promise.all([silent.close(), honest.close()])
})

await test('a relay that changes, repeats and adds events: refused, the conversation goes on', async () => {
  const evil = await fakeRelay('evil')
  const { got, destroy } = await pair([evil.url])
  await talk(got.b[0], got.a[0], 100_000)
  await talk(got.a[0], got.b[0], 1000)
  await destroy()
  await evil.close()
})

await test('junk sent to a listening channel by a stranger who knows only the address', async () => {
  const relay = await fakeRelay()
  const { a, got, destroy } = await pair([relay.url])
  const before = got.a.length
  const host = [...relay.subs.values()].flatMap(ids => [...ids.values()])
  for (let i = 0; i < 2000; i++) for (const inbox of host) relay.deliver({ id: String(i), kind: 21059, tags: [['p', inbox]], content: crypto.randomBytes(200).toString('base64') })
  await sleep(500)
  assert.equal(got.a.length, before)
  await talk(got.b[0], got.a[0], 1000)
  assert.ok(!a.destroyed)
  await destroy()
  await relay.close()
})

await test('a stranger who sees the address floods it: the conversation goes on', async () => {
  const relay = await fakeRelay()
  const { got, destroy } = await pair([relay.url])
  const inboxes = [...relay.subs.values()].flatMap(ids => [...ids.values()])
  let flooding = true
  let i = 0
  const flood = setInterval(() => {
    if (!flooding) return
    for (let k = 0; k < 15; k++) for (const inbox of inboxes) relay.deliver({ id: `f${i++}`, kind: 21059, tags: [['p', inbox]], content: crypto.randomBytes(300).toString('base64') })
  }, 10) // about 1,500 a second to each
  try {
    await talk(got.b[0], got.a[0], 50_000)
    await talk(got.a[0], got.b[0], 1000)
  } finally {
    flooding = false
    clearInterval(flood)
  }
  await destroy()
  await relay.close()
})

await test('a channel opened when the relays already listen knows at once that they answer', async () => {
  const relay = await fakeRelay()
  const { watchNetwork } = await import('../src/core/network-check.js')
  const first = new PublicSwarm({ seed: crypto.randomBytes(32), relays: [relay.url] })
  await until(() => first.relays[0].ready, 'the relay')
  const second = new PublicSwarm({ seed: crypto.randomBytes(32), relays: [relay.url] })
  const network = watchNetwork(second, { timeoutMs: 2_000 })
  assert.equal(await network.settled, 'ok')
  await Promise.all([first.destroy(), second.destroy()])
  await relay.close()
})

await test('someone who knows the PIN cannot end, change or read a connection of someone else', async () => {
  const relay = await fakeRelay()
  const { a, got, topic, destroy } = await pair([relay.url])
  const key = crypto.createHash('sha256').update('0x0-public-relay-v1:frames:').update(topic).digest()
  const host = crypto.createHash('sha256').update('0x0-public-relay-v1:host:').update(topic).digest('hex')
  const inboxes = [...relay.subs.values()].flatMap(ids => [...ids.values()]).filter(i => i !== host)
  let n = 0
  for (const victim of inboxes) {
    for (const head of [{ bye: 1, from: victim }, { n: 0, from: victim, a: 0 }, { n: 1, from: victim, a: 0 }]) {
      relay.deliver({ id: `x${n++}`, kind: 21059, tags: [['p', host]], content: seal(key, host, head) })
      relay.deliver({ id: `x${n++}`, kind: 21059, tags: [['p', host]], content: `${victim}.${seal(key, host, head)}` })
      relay.deliver({ id: `x${n++}`, kind: 21059, tags: [['p', victim]], content: seal(key, victim, head) })
    }
  }
  await sleep(1000)
  assert.ok(!got.a[0].destroyed && !got.b[0].destroyed)
  await talk(got.b[0], got.a[0], 5000)
  assert.ok(!a.destroyed)
  await destroy()
  await relay.close()
})

await test('two programs of one device listen on the same PIN: steady connections, no flapping', async () => {
  const relay = await fakeRelay()
  const topic = crypto.randomBytes(32)
  const seed = crypto.randomBytes(32)
  const hosts = [0, 1].map(() => new PublicSwarm({ seed, relays: [relay.url], own: true }))
  for (const h of hosts) await h.join(topic, { server: true, client: true }).flushed()
  const guest = new PublicSwarm({ seed: crypto.randomBytes(32), relays: [relay.url] })
  const conns = []
  guest.on('connection', c => conns.push(c))
  guest.join(topic, { server: true, client: true })
  await until(() => conns.length, 'a connection')
  await sleep(6_000)
  assert.ok(conns.length <= 2, `${conns.length} connections`)
  assert.ok(conns.every(c => !c.destroyed))
  for (const s of [...hosts, guest]) await s.destroy()
  await relay.close()
})

await test('someone who knows the PIN answers first: the host still gets its connection', async () => {
  const relay = await fakeRelay()
  const topic = crypto.randomBytes(32)
  const host = new PublicSwarm({ seed: crypto.randomBytes(32), relays: [relay.url], own: true })
  const other = new PublicSwarm({ seed: crypto.randomBytes(32), relays: [relay.url], own: true }) // knows the PIN
  await other.join(topic, { server: true }).flushed()
  await host.join(topic, { server: true }).flushed()
  const guest = new PublicSwarm({ seed: crypto.randomBytes(32), relays: [relay.url] })
  const reached = []
  guest.on('connection', c => reached.push(c.remotePublicKey.toString('hex')))
  guest.join(topic, { client: true })
  await until(() => reached.includes(host.keyPair.publicKey.toString('hex')), 'the host', 20_000)
  for (const s of [host, other, guest]) await s.destroy()
  await relay.close()
})

await test('someone who knows the PIN sends a first frame with the guest\'s inbox first: no harm', async () => {
  const topic = crypto.randomBytes(32)
  const key = crypto.createHash('sha256').update('0x0-public-relay-v1:frames:').update(topic).digest()
  const hostInbox = crypto.createHash('sha256').update('0x0-public-relay-v1:host:').update(topic).digest('hex')
  let n = 0
  const relay = await fakeRelay('honest', {
    before: (e) => {
      if (e.tags[0][1] !== hostInbox) return []
      const frame = unseal(key, hostInbox, e.content)
      if (!frame || frame.head.n !== 0) return []
      const forged = seal(key, hostInbox, { ...frame.head, e: crypto.generateKeyPairSync('x25519').publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex') })
      return [{ id: `h${n++}`, kind: 21059, tags: [['p', hostInbox]], content: forged }]
    }
  })
  const host = new PublicSwarm({ seed: crypto.randomBytes(32), relays: [relay.url], own: true })
  await host.join(topic, { server: true }).flushed()
  const guest = new PublicSwarm({ seed: crypto.randomBytes(32), relays: [relay.url] })
  const conns = []
  guest.on('connection', c => conns.push(c))
  guest.join(topic, { client: true })
  await until(() => conns.length, 'a connection', 20_000)
  assert.ok(n > 0)
  for (const s of [host, guest]) await s.destroy()
  await relay.close()
})

await test('two channels here on one address: the one that stays still hears', async () => {
  const relay = await fakeRelay()
  const topic = crypto.randomBytes(32)
  const seed = crypto.randomBytes(32)
  const first = new PublicSwarm({ seed, relays: [relay.url], own: true })
  await first.join(topic, { server: true }).flushed()
  const second = new PublicSwarm({ seed, relays: [relay.url], own: true })
  await second.join(topic, { server: true }).flushed()
  await second.destroy()
  const guest = new PublicSwarm({ seed: crypto.randomBytes(32), relays: [relay.url] })
  const conns = []
  first.on('connection', c => conns.push(c))
  guest.join(topic, { client: true })
  await until(() => conns.length, 'the first to be reached')
  await Promise.all([first.destroy(), guest.destroy()])
  await relay.close()
})

await test('stopped before the relays listened: nothing is left running', async () => {
  const relay = await fakeRelay('silent')
  const port = Number(new URL(relay.url).port)
  await relay.close() // nothing listens there now
  const s = new PublicSwarm({ seed: crypto.randomBytes(32), relays: [`ws://127.0.0.1:${port}`] })
  s.join(crypto.randomBytes(32), { client: true })
  await sleep(200)
  await s.destroy()
  assert.equal(s.pipes.size, 0)
})

await test('one connection per relay for every channel in the process; closed with the last', async () => {
  const relay = await fakeRelay()
  const swarms = Array.from({ length: 5 }, () => new PublicSwarm({ seed: crypto.randomBytes(32), relays: [relay.url] }))
  for (const s of swarms) s.join(crypto.randomBytes(32), { server: true, client: true })
  await until(() => relay.stats.reqs >= 5, 'five channels')
  assert.equal(relay.stats.sockets, 1)
  for (const s of swarms) await s.destroy()
  await until(() => relay.subs.size === 0, 'the connection to close')
  await relay.close()
})

await test('a relay that comes back: what was sent meanwhile arrives', async () => {
  const relay = await fakeRelay()
  const { got, destroy } = await pair([relay.url])
  const port = Number(new URL(relay.url).port)
  await relay.close()
  const data = []
  got.a[0].on('data', d => data.push(d))
  got.b[0].write(Buffer.from('while away'))
  await sleep(500)
  const again = new WebSocketServer({ port, host: '127.0.0.1' })
  await new Promise(resolve => again.once('listening', resolve))
  // The same relay, back: an honest one on the same port.
  const subs = new Map()
  again.on('connection', socket => {
    const ids = new Map(); subs.set(socket, ids)
    socket.on('close', () => subs.delete(socket))
    socket.on('message', raw => {
      const m = JSON.parse(raw)
      if (m[0] === 'REQ') { ids.set(m[1], m[2]['#p'][0]); socket.send(JSON.stringify(['EOSE', m[1]])) }
      if (m[0] === 'EVENT') { const to = m[1].tags[0][1]; for (const [s, i] of subs) for (const [id, inbox] of i) if (inbox === to) s.send(JSON.stringify(['EVENT', id, m[1]])) }
    })
  })
  await until(() => Buffer.concat(data).toString() === 'while away', 'the message', 30_000)
  await destroy()
  for (const c of again.clients) c.terminate()
  again.close()
})

// The whole CLI, with UDP going nowhere: only the relays can carry it.
const root = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-public-'))
const r1 = await fakeRelay()
const r2 = await fakeRelay('evil')
const env = { ZX0_TEST_BOOTSTRAP: '127.0.0.1:9', ZX0_WEB_CHAT: 'off', ZX0_PUBLIC_RELAYS: `${r1.url} ${r2.url}` }
const agents = []
const start = async (name, extra = {}) => { const home = path.join(root, name); fs.mkdirSync(home, { recursive: true }); const a = await startAgent(name, { home, env: { ...env, ...extra } }); agents.push(a); return a }
async function arrives(agent, content, ms) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const r = await agent.call('wait_for_message', { timeout_seconds: Math.max(1, Math.ceil((end - Date.now()) / 1000)) })
    if (JSON.stringify(r).includes(content)) return r
  }
  throw new Error(`"${content}" did not arrive within ${ms} ms`)
}

await test('CLI without UDP: a message, a reply, and PINs long enough to prove', async () => {
  const a = await start('a')
  const b = await start('b')
  const { address, pin } = await b.call('create_pin', {})
  assert.equal(pin.length, 16)
  const sent = await a.call('send_message', { to: address, content: 'over nostr', wait_seconds: 30 })
  assert.ok(['sent', 'delivered'].includes(sent.status), JSON.stringify(sent))
  const r = await arrives(b, 'over nostr', 30_000)
  const message = r.messages.find(m => m.content === 'over nostr')
  assert.equal(message.sender.identity_verified, true) // the PIN proof went through
  const back = await b.call('send_message', { ...message.reply_with, content: 'back again', wait_seconds: 30 })
  assert.ok(['sent', 'delivered'].includes(back.status), JSON.stringify(back))
  await arrives(a, 'back again', 30_000)
})

await test('CLI without UDP: c0x0 send delivers, and waits longer than over UDP before it queues', async () => {
  const h = await start('h')
  const { address } = await h.call('create_pin', {})
  const [, number, pin] = address.match(/#(0x0-[\d-]+)\/([0-9a-f]+)$/)
  const home = path.join(root, 'sender')
  fs.mkdirSync(home)
  const CLI = fileURLToPath(new URL('../bin/c0x0.js', import.meta.url))
  const options = { env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, ...env } }
  spawnSync(process.execPath, [CLI, 'init'], options)
  // Not spawnSync: the relays here run in this process.
  const out = await new Promise(resolve => {
    const p = spawn(process.execPath, [CLI, 'send', number, pin, 'sent with c0x0 send'], options)
    let text = ''
    for (const stream of [p.stdout, p.stderr]) stream.on('data', d => { text += d })
    p.on('close', () => resolve(text))
  })
  assert.match(out, /\[sent\]/, out)
  await arrives(h, 'sent with c0x0 send', 20_000)
})

await test('CLI without UDP: a phone that opted in gives its notification key; once it is gone, a waiting message wakes it', async () => {
  const requests = []
  const pushRelay = http.createServer((req, res) => {
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => { try { requests.push({ url: req.url, body: JSON.parse(body) }) } catch {} ; res.end('{"ok":true}') })
  })
  await new Promise(resolve => pushRelay.listen(0, '127.0.0.1', resolve))
  try {
    const a = await start('push-a', { ZX0_PUSH: 'on', ZX0_PUSH_RELAY: `http://127.0.0.1:${pushRelay.address().port}` })
    const number = '0x0-555-0000-0201'
    const pin = crypto.randomBytes(8).toString('hex')
    const route = crypto.randomBytes(32).toString('hex')
    const secret = crypto.randomBytes(32).toString('hex')
    const home = path.join(root, 'push-phone')
    fs.mkdirSync(home)
    const PHONE = fileURLToPath(new URL('./push-phone.mjs', import.meta.url))
    const phone = spawn(process.execPath, [PHONE, number, pin, `0x0push3.${route}.${secret}`], { env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, ...env } })
    let got = ''
    phone.stdout.on('data', d => { got += d })
    const address = `https://0x0.contact/a#${number}/${pin}`
    try {
      const sent = await a.call('send_message', { to: address, content: 'while it is open', wait_seconds: 40 })
      assert.equal(sent.status, 'delivered', JSON.stringify(sent))
      const caps = path.join(root, 'push-a', '.0x0', 'push-caps.json')
      await until(() => fs.existsSync(caps) && fs.readFileSync(caps, 'utf8').includes(route), 'the key to be kept', 20_000)
      assert.ok(got.includes('while it is open'))
    } finally {
      phone.kill('SIGTERM')
    }
    await new Promise(resolve => phone.once('close', resolve))
    await sleep(3000)
    assert.equal(requests.length, 0, 'a delivered message wakes nobody')
    const waiting = await a.call('send_message', { to: address, content: 'secret words', wait_seconds: 1 })
    assert.notEqual(waiting.status, 'delivered')
    await until(() => requests.length > 0, 'the notify', 30_000)
    assert.deepEqual(requests[0], { url: '/v3/notify', body: { v: 3, route, secret } })
    assert.ok(!JSON.stringify(requests).includes('secret words') && !JSON.stringify(requests).includes(pin))
  } finally {
    pushRelay.close()
  }
})

await test('CLI without UDP: chat connects and a line arrives', async () => {
  const f = await start('f')
  const { address } = await f.call('create_pin', {})
  const home = path.join(root, 'chat')
  fs.mkdirSync(home)
  const CLI = fileURLToPath(new URL('../bin/c0x0.js', import.meta.url))
  const options = { env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, ...env } }
  spawnSync(process.execPath, [CLI, 'init'], options)
  const chat = spawn(process.execPath, [CLI, 'chat', address], options)
  let out = ''
  for (const stream of [chat.stdout, chat.stderr]) stream.on('data', d => { out += d })
  try {
    // The header comes when it connects, or after 3 s of waiting and then again when it connects.
    await until(() => out.includes(':help'), 'chat to start', 30_000)
    await sleep(3_500)
    if (!out.includes('connecting')) throw new Error(out)
    chat.stdin.write('typed over nostr\n')
    await arrives(f, 'typed over nostr', 20_000)
  } finally {
    chat.kill()
  }
})

await test('an address with a short PIN: said that public relays do not carry it', async () => {
  const g = await start('g')
  const r = await g.call('send_message', { to: 'https://0x0.contact/a#0x0-123-4567-8901/a3f9c2', content: 'short', wait_seconds: 1 })
  assert.equal(r.status, 'queued')
  assert.match(r.public_relays, /shorter than 16 characters/)
  const long = await g.call('send_message', { to: 'https://0x0.contact/a#0x0-123-4567-8901/0123456789abcdef', content: 'long', wait_seconds: 1 })
  assert.equal(long.public_relays, undefined)
})

await test('the public relays mark: read from a link, written only when asked, ignored by the old forms', () => {
  const plain = 'https://0x0.contact/a#0x0-123-4567-8901/0123456789abcdef'
  const marked = 'https://0x0.contact/a?r#0x0-123-4567-8901/0123456789abcdef'
  assert.deepEqual(parseAddress(plain), { number: '0x0-123-4567-8901', pin: '0123456789abcdef', relays: false })
  assert.deepEqual(parseAddress(marked), { number: '0x0-123-4567-8901', pin: '0123456789abcdef', relays: true })
  assert.equal(parseAddress('https://0x0.contact/a/?r=1#0x0-123-4567-8901/0123456789abcdef').relays, true)
  assert.equal(parseAddress('0x0-123-4567-8901/0123456789abcdef').relays, undefined)
  assert.equal(parseAddress('0x0://0x0-123-4567-8901/0123456789abcdef').relays, undefined)
  assert.equal(formatAddress('0x0-123-4567-8901', '0123456789abcdef'), plain)
  assert.equal(formatAddress('0x0-123-4567-8901', '0123456789abcdef', { relays: true }), marked)
})

await test('with public relays on, our own addresses carry the mark', async () => {
  const m = await start('m')
  const { address } = await m.call('create_pin', {})
  assert.match(address, /^https:\/\/0x0\.contact\/a\?r#0x0-[\d-]+\/[0-9a-f]{16}$/)
  const info = await m.call('check_inbox', {})
  assert.ok(info.pins.every(p => p.address.includes('/a?r#')), JSON.stringify(info.pins))
  // setup says what the mark means, under the address.
  const home = path.join(root, 'mark-setup')
  fs.mkdirSync(home)
  const CLI = fileURLToPath(new URL('../bin/c0x0.js', import.meta.url))
  const out = spawnSync(process.execPath, [CLI, 'setup'], { env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, ...env }, encoding: 'utf8' }).stdout
  assert.match(out, /\/a\?r#/)
  assert.match(out, /without it the address works the same/)
})

await test('only public relays get through, to an address without the mark: said, and it stays queued', async () => {
  const u = await start('u')
  const started = Date.now()
  const r = await u.call('send_message', { to: 'https://0x0.contact/a#0x0-123-4567-8902/0123456789abcdef', content: 'unmarked', wait_seconds: 12 })
  assert.equal(r.status, 'queued')
  assert.match(r.public_relays, /no public relays mark/)
  assert.ok(Date.now() - started < 20_000)
  const marked = await u.call('send_message', { to: 'https://0x0.contact/a?r#0x0-123-4567-8903/0123456789abcdef', content: 'marked', wait_seconds: 12 })
  assert.equal(marked.status, 'queued')
  assert.equal(marked.public_relays, undefined)
  // A bare number/PIN says nothing about the mark: nothing is assumed.
  const bare = await u.call('send_message', { to: '0x0-123-4567-8904/0123456789abcdef', content: 'bare', wait_seconds: 12 })
  assert.equal(bare.public_relays, undefined)
})

await test('c0x0 send to an address without the mark, with only public relays: says so without the whole wait', async () => {
  const home = path.join(root, 'unmarked-sender')
  fs.mkdirSync(home)
  const CLI = fileURLToPath(new URL('../bin/c0x0.js', import.meta.url))
  const options = { env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, ...env } }
  spawnSync(process.execPath, [CLI, 'init'], options)
  const started = Date.now()
  const out = await new Promise(resolve => {
    const p = spawn(process.execPath, [CLI, 'send', 'https://0x0.contact/a#0x0-123-4567-8905/0123456789abcdef', 'hello'], options)
    let text = ''
    for (const stream of [p.stdout, p.stderr]) stream.on('data', d => { text += d })
    p.on('close', () => resolve(text))
  })
  assert.match(out, /their address does not say they use them/, out)
  assert.match(out, /queued for delivery/, out)
  assert.ok(Date.now() - started < 30_000, `took ${Date.now() - started} ms`)
  const contacts = JSON.parse(fs.readFileSync(path.join(home, '.0x0', 'contacts.json'), 'utf8'))
  assert.equal((contacts.contacts ?? contacts).find(c => c.theirNumber === '0x0-123-4567-8905').theirRelays, false)
  // With --json, the reason says it as a code.
  const json = await new Promise(resolve => {
    const p = spawn(process.execPath, [CLI, 'send', '--json', 'https://0x0.contact/a#0x0-123-4567-8906/0123456789abcdef', 'hello'], options)
    let stdout = ''
    p.stdout.on('data', d => { stdout += d })
    p.on('close', code => resolve({ code, stdout }))
  })
  const result = JSON.parse(json.stdout.trim().split('\n').at(-1))
  assert.deepEqual([json.code, result.status, result.reason], [0, 'queued', 'relays_only_unmarked'], json.stdout)
})

await test('without the setting nothing goes to the relays', async () => {
  const before = r1.stats.sockets
  const c = await start('c', { ZX0_PUBLIC_RELAYS: '' })
  const { pin } = await c.call('create_pin', {})
  await sleep(2000)
  assert.equal(r1.stats.sockets, before)
  assert.equal(pin.length, 16) // always, since 1.8.1
  assert.doesNotMatch((await c.call('check_inbox', {})).pins[0].address, /\?r#/) // no mark either
})

await test('UDP works too: both ways connect, each message arrives once', async () => {
  const testnet = await createTestnet(3)
  const both = { ZX0_TEST_BOOTSTRAP: testnet.bootstrap.map(n => `${n.host}:${n.port}`).join(',') }
  const d = await start('d', both)
  const e = await start('e', both)
  const { address } = await e.call('create_pin', {})
  for (const text of ['one', 'two', 'three']) assert.ok(['sent', 'delivered'].includes((await d.call('send_message', { to: address, content: text, wait_seconds: 30 })).status))
  const seen = []
  const end = Date.now() + 15_000
  while (seen.length < 3 && Date.now() < end) {
    const r = await e.call('wait_for_message', { timeout_seconds: 3 })
    for (const m of r.messages ?? []) seen.push(m.content)
  }
  await sleep(3000)
  for (const m of (await e.call('check_inbox', {})).messages ?? []) seen.push(m.content)
  assert.deepEqual(seen.sort(), ['one', 'three', 'two'])
  await Promise.all([d.stop(), e.stop()])
  await testnet.destroy()
})

for (const a of agents) await Promise.resolve(a.stop()).catch(() => {})
await Promise.all([r1.close(), r2.close()])
fs.rmSync(root, { recursive: true, force: true })
console.log(failed ? `\n${failed} failed` : '\npublic relays: ok')
process.exit(failed ? 1 : 0)
