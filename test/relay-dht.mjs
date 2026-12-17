// What a dishonest relay, client or peer can do, and the faults we found in 0.4.3. Local DHT only.
import { test as nodeTest, after } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { createRequire } from 'node:module'
import { setTimeout as sleep } from 'node:timers/promises'

const require = createRequire(import.meta.url)
const DHT = require('hyperdht')
const createTestnet = require('hyperdht/testnet')
const WebSocket = require('ws')
const { startRelay } = require('../src/relay/server.cjs')
const Node = require('../src/relay/dht/index.cjs')
const RelayStream = require('../src/relay/dht/ws.cjs')
const m = require('../src/relay/dht/messages.cjs')

// The runner reports these only in its exit code, without a failed test.
let uncaught = 0
process.on('uncaughtExceptionMonitor', (err) => { uncaught++; console.error('UNCAUGHT', err) })
process.on('unhandledRejection', (err) => { console.error('UNHANDLED', err); process.exitCode = 1; throw err })

const { bootstrap, destroy } = await (async () => { const t = await createTestnet(3); return { bootstrap: t.bootstrap, destroy: () => t.destroy() } })()
// The forced exit below would otherwise say 0 whatever happened.
let unfinished = 0
const test = (name, fn) => {
  unfinished++
  return nodeTest(name, { timeout: 60_000 }, async () => { await fn(); unfinished-- })
}
const closing = [destroy]
after(async () => { for (const fn of closing.reverse()) await Promise.resolve().then(fn).catch(() => {}); setTimeout(() => process.exit(unfinished || uncaught ? 1 : 0), 500) })

const relays = []
async function relay (hooks = {}) {
  const nodes = []
  const r = await startRelay({ currentToken: () => hooks.token?.() ?? 't', limits: hooks.limits, bootstrap, onSession: (node) => { nodes.push(node); hooks.onSession?.(node) } })
  relays.push(r)
  closing.push(() => r.close())
  return { ...r, nodes }
}
async function client (r, { quiet } = {}) {
  const socket = new WebSocket(`ws://127.0.0.1:${r.port}`, { headers: { Authorization: 'Bearer t' } })
  socket.on('error', () => {})
  // At once, as client.cjs does: the relay's first frame can come together with the upgrade.
  const stream = await new Promise((resolve, reject) => { socket.once('open', () => resolve(new RelayStream(true, socket))); socket.once('error', reject) })
  stream.on('error', quiet ? () => {} : (err) => console.error('client stream', err.message))
  const node = new Node(stream)
  node.socket = socket
  node.closed = new Promise(resolve => stream.once('close', resolve))
  closing.push(() => socket.terminate())
  return node
}
function peer () {
  const dht = new DHT({ bootstrap })
  closing.push(() => dht.destroy({ force: true }))
  return dht
}
const within = (promise, what, ms = 8_000) => Promise.race([promise, sleep(ms).then(() => { throw new Error(`timed out: ${what}`) })])
const first = (conn, what, ms) => within(new Promise((resolve, reject) => { conn.once('data', d => resolve(d.toString())); conn.once('error', reject) }), what, ms)
const echo = (conn) => { conn.on('error', () => {}); conn.on('data', d => conn.write(d)) }

// The relay still serves others.
async function serves (r) {
  const c = await client(r)
  const server = c.createServer(echo)
  const keyPair = Node.keyPair()
  await within(server.listen(keyPair), 'listen')
  const conn = peer().connect(keyPair.publicKey)
  conn.write('ping')
  assert.equal(await first(conn, 'the echo'), 'ping')
  conn.destroy()
  c.socket.terminate()
}

test('both directions, and the key of the peer is the proved one', async () => {
  const r = await relay()
  const c = await client(r)
  const seen = []
  const server = c.createServer((conn) => { seen.push(conn.remotePublicKey); echo(conn) })
  const keyPair = Node.keyPair()
  await server.listen(keyPair)
  const mine = DHT.keyPair()
  const conn = peer().connect(keyPair.publicKey, { keyPair: mine })
  conn.write('in')
  assert.equal(await first(conn, 'in'), 'in')
  assert.deepEqual(seen[0], mine.publicKey)

  const other = peer()
  const theirs = DHT.keyPair()
  const there = other.createServer(echo)
  await there.listen(theirs)
  const out = c.connect(theirs.publicKey, { keyPair: Node.keyPair() })
  out.write('out')
  assert.equal(await first(out, 'out'), 'out')
})

test('both sides pass on where a server can be reached', async () => {
  const r = await relay()
  const c = await client(r)
  const keyPair = Node.keyPair()
  const topic = crypto.randomBytes(32)
  await c.createServer(echo).listen(keyPair)
  await c.announce(topic, keyPair).resume().finished()
  const found = []
  for await (const { peers } of peer().lookup(topic)) found.push(...peers)
  assert.ok(found.length && found.every(p => p.publicKey.equals(keyPair.publicKey) && p.relayAddresses.length))

  let given
  const connect = r.dht.connect
  r.dht.connect = (key, options) => { given = options.relayAddresses; return connect.call(r.dht, key, options) }
  const conn = c.connect(keyPair.publicKey, { keyPair: Node.keyPair(), relayAddresses: found[0].relayAddresses })
  conn.write('x')
  await first(conn, 'the echo')
  const plain = list => list.map(({ host, port }) => `${host}:${port}`)
  assert.deepEqual(plain(given), plain(found[0].relayAddresses))
})

test('no message has room for a secret key or for the relay to name a peer', () => {
  const secret = Buffer.alloc(64, 1)
  const named = Buffer.alloc(32, 2)
  const all = { alias: 1, remoteAlias: 2, serverAlias: 3, handshakeId: 4, id: 5, version: 1, publicKey: Buffer.alloc(32), topic: Buffer.alloc(32), relayAddresses: [], secretKey: secret, custodial: true }
  const { encode } = require('compact-encoding')
  for (const name of ['handshake', 'listen', 'announce', 'unannounce', 'connection', 'open']) {
    const bytes = encode(m[name], { ...all, remotePublicKey: named })
    assert.equal(bytes.indexOf(secret), -1, name)
    assert.equal(bytes.indexOf(named), -1, name)
  }
  assert.equal(encode(m.connect, { ...all, remotePublicKey: named }).indexOf(secret), -1)
})

test('a relay cannot use a handshake for another server, twice, or before it is done', async () => {
  const r = await relay()
  const c = await client(r)
  const keys = [Node.keyPair(), Node.keyPair()]
  const got = [[], []]
  const servers = keys.map((_, i) => c.createServer((conn) => { got[i].push(conn); conn.on('error', () => {}) }))
  for (let i = 0; i < 2; i++) await servers[i].listen(keys[i])

  const { connection } = r.nodes[0]._protocol
  const send = connection.send
  let honest
  connection.send = (message) => {
    honest = message
    send.call(connection, { ...message, serverAlias: servers[1]._alias }) // made with server 0
    send.call(connection, { ...message, handshakeId: 4_000_000_000 })
  }
  const conn = peer().connect(keys[0].publicKey)
  conn.on('error', () => {})
  while (!honest) await sleep(20)
  await sleep(300)
  assert.equal(got[1].length, 0, 'shown on the wrong server')
  assert.equal(got[0].length, 0)
  send.call(connection, honest)
  send.call(connection, honest)
  await sleep(300)
  assert.equal(got[0].length, 1, 'accepted once')
})

test('a relay cannot open an outgoing connection before the peer proved its key', async () => {
  const r = await relay()
  const c = await client(r)
  const silent = DHT.keyPair()
  await peer().createServer({ firewall: () => new Promise(() => {}) }, () => {}).listen(silent)
  const conn = c.connect(silent.publicKey)
  conn.on('error', () => {})
  let opened = false
  conn.on('open', () => { opened = true })
  while (!r.nodes[0]?._connections.size) await sleep(10)
  const [alias] = r.nodes[0]._connections.keys()
  const p = r.nodes[0]._protocol
  for (let id = 0; id < 200; id++) p.open.send({ alias: 1, remoteAlias: alias, handshakeId: id })
  await sleep(300)
  assert.equal(opened, false)
  conn.destroy()
})

test('garbage from a peer costs nobody the connection', async () => {
  const r = await relay()
  const c = await client(r)
  const keyPair = Node.keyPair()
  await c.createServer(echo).listen(keyPair)
  const p = peer()
  const target = DHT.hash(keyPair.publicKey)
  const tries = []
  for await (const data of p.findPeer(target, { hash: false })) {
    for (const n of [0, 1, 120, 900]) tries.push(p._router.peerHandshake(target, { noise: crypto.randomBytes(n), socket: null }, data.from).catch(() => {}))
  }
  assert.ok(tries.length)
  await Promise.race([Promise.all(tries), sleep(1_500)])
  const conn = p.connect(keyPair.publicKey)
  conn.write('still there')
  assert.equal(await first(conn, 'the echo'), 'still there')
  assert.equal(r.nodes.length, 1)
})

test('a peer that breaks off is reported to the client', async () => {
  const r = await relay()
  const c = await client(r)
  const keyPair = Node.keyPair()
  let close
  const closed = new Promise((resolve) => { close = resolve })
  await c.createServer((conn) => { conn.on('error', () => {}); conn.on('close', close) }).listen(keyPair)
  const conn = peer().connect(keyPair.publicKey)
  conn.on('error', () => {})
  await within(new Promise(resolve => conn.once('open', resolve)), 'open')
  await sleep(100)
  conn.rawStream.destroy()
  await within(closed, 'close at the client')
  await serves(r)
})

test('a client that comes back before its old connection is noticed takes over its key', async () => {
  const r = await relay()
  const keyPair = Node.keyPair()
  const old = await client(r)
  await old.createServer(() => assert.fail('the old one was called')).listen(keyPair)
  old.socket._socket.pause() // gone, without a word
  const c = await client(r)
  await within(c.createServer(echo).listen(keyPair), 'listen again', 5_000)
  const conn = peer().connect(keyPair.publicKey)
  conn.write('new')
  assert.equal(await first(conn, 'the echo'), 'new')
  old.socket.terminate()
  await sleep(200)
  const again = peer().connect(keyPair.publicKey)
  again.write('new')
  assert.equal(await first(again, 'the echo after the old one closed'), 'new')
})

test('a client lost while the relay waits for its signature can listen again', async () => {
  const r = await relay()
  const keyPair = Node.keyPair()
  const old = await client(r, { quiet: true })
  old._signees.set = () => old._signees // never signs
  old.createServer().listen(keyPair)
  while (!r.nodes[0]?._signatures.size) await sleep(10)
  old.socket.terminate()
  await sleep(100)
  const c = await client(r)
  await within(c.createServer(echo).listen(keyPair), 'listen again')
  const conn = peer().connect(keyPair.publicKey)
  conn.write('back')
  assert.equal(await first(conn, 'the echo'), 'back')
})

test('two clients call the same peer at the same moment', async () => {
  const r = await relay()
  const there = peer()
  const theirs = DHT.keyPair()
  await there.createServer(echo).listen(theirs)
  const clients = await Promise.all([1, 2, 3, 4].map(() => client(r)))
  for (let round = 0; round < 5; round++) {
    await Promise.all(clients.map(async (c, i) => {
      const conn = c.connect(theirs.publicKey, { keyPair: Node.keyPair() })
      conn.write(`${round}-${i}`)
      assert.equal(await first(conn, 'the echo'), `${round}-${i}`)
      conn.destroy()
    }))
  }
})

test('a hostile client cannot stop the relay', async () => {
  const r = await relay()
  for (let round = 0; round < 60; round++) {
    const c = await client(r, { quiet: true })
    const p = c._protocol
    const key = crypto.randomBytes(32)
    const id = crypto.randomInt(5)
    const tries = [
      () => { p.listen.send({ alias: 1, publicKey: key }); p.listen.send({ alias: 1, publicKey: key }) },
      () => { p.listen.send({ alias: 1, publicKey: key }); p.listen.send({ alias: 2, publicKey: key }) },
      () => { p.connect.send({ alias: 1, publicKey: key, remotePublicKey: Buffer.alloc(32), relayAddresses: [{ host: '127.0.0.1', port: 1 }] }); p.data.send({ alias: 1, data: [key] }); p.end.send({ alias: 1 }); p.data.send({ alias: 1, data: [key] }) },
      () => { p.lookup.send({ id: 1, topic: key }); p.lookup.send({ id: 1, topic: key }) },
      () => { for (let i = 0; i < 2000; i += 1) p.noiseReply.send({ id: i, isInitiator: false, complete: i % 2, payload: key, remotePublicKey: key, remoteId: key, holepunchSecret: key }) },
      () => { for (let i = 0; i < 2000; i += 1) p.signature.send({ id: i, signature: key }) },
      () => c.socket.send(crypto.randomBytes(1 + crypto.randomInt(300))),
      () => c.socket.send('text'),
      () => { c.socket.send(Buffer.alloc(0)); p.connected.send({ alias: id, remoteAlias: id }); p.close.send({ alias: id }); p.destroy.send({ paired: true, alias: id, error: 'x' }) },
      () => { p.listen.send({ alias: 1, publicKey: key }); c.socket.terminate() },
      () => { c.createServer().listen(Node.keyPair()); c._signees.clear() },
      () => p.handshake.send({ version: 99 })
    ]
    tries[round % tries.length]()
    await sleep(round % 3 ? 0 : 30)
    if (round % 2) c.socket.terminate()
  }
  await sleep(500)
  await serves(r)
})

test('a hostile relay cannot stop the client', async () => {
  const r = await relay()
  const c = await client(r, { quiet: true })
  const keyPair = Node.keyPair()
  const server = c.createServer(echo)
  await server.listen(keyPair)
  const out = c.connect(Node.keyPair().publicKey)
  out.on('error', () => {})
  const query = c.lookup(crypto.randomBytes(32))
  query.on('error', () => {})
  query.resume()
  await sleep(50)
  const key = crypto.randomBytes(32)
  const p = r.nodes[0]._protocol
  for (let alias = 0; alias < 60; alias++) {
    p.open.send({ alias, remoteAlias: alias, handshakeId: alias })
    p.connection.send({ alias, serverAlias: alias, handshakeId: alias })
    p.noiseSend.send({ isInitiator: true, id: alias, remoteStreamAlias: alias, payload: key })
    p.noiseSend.send({ isInitiator: true, id: alias, remoteStreamAlias: alias, payload: key })
    p.noiseReceive.send({ isInitiator: true, id: alias, payload: key })
    p.noiseReceive.send({ isInitiator: false, id: 100 + alias, serverAlias: alias, payload: key })
    p.noiseSend.send({ isInitiator: false, id: 100 + alias, payload: key })
    p.signAnnounce.send({ id: alias, signee: alias, token: key, peerId: null, relayAddresses: [] })
    p.end.send({ alias })
    p.destroy.send({ paired: alias % 2 === 0, alias, remoteAlias: alias, error: 'x' })
  }
  for (let id = 0; id < 500; id++) p.result.send({ id, data: key.subarray(0, id % 32) })
  await sleep(300)
  for (let i = 0; i < 40; i++) {
    const c = await client(r, { quiet: true })
    await c.ready()
    await sleep(5)
    const session = r.nodes.at(-1)._protocol._stream._socket
    session.send(crypto.randomBytes(1 + crypto.randomInt(200)))
    await sleep(5)
  }
  const fresh = await client(r)
  await within(fresh.createServer(echo).listen(Node.keyPair()), 'a new session')
})

test('nothing is left on the relay when a client goes', async () => {
  const r = await relay()
  const c = await client(r)
  const keyPair = Node.keyPair()
  await c.createServer(echo).listen(keyPair)
  for (let i = 0; i < 5; i++) {
    const conn = peer().connect(keyPair.publicKey)
    conn.on('error', () => {})
    conn.write('x')
    await first(conn, 'the echo')
  }
  assert.equal(c._handshakes.size, 0)
  c.socket.terminate()
  await sleep(1_500)
  const node = r.nodes[0]
  for (const map of ['_servers', '_queries', '_connecting', '_connections', '_handshakes', '_signatures']) assert.equal(node[map].size, 0, map)
  assert.equal(r.dht.listening.size, 0)
})

test('numbers that are too large end the session, not the process', async () => {
  const r = await relay()
  const huge = Buffer.alloc(9, 0xff)
  for (const bytes of [huge, Buffer.concat([Buffer.from([0]), huge]), Buffer.concat([Buffer.from([1]), huge]), Buffer.concat([Buffer.from([1, 1]), huge]), Buffer.concat([Buffer.from([0, 1]), huge])]) {
    const c = await client(r, { quiet: true })
    await c.ready()
    c.socket.send(bytes)
    const d = await client(r, { quiet: true })
    await d.ready()
    r.nodes.at(-1)._protocol._stream._socket.send(bytes)
    await sleep(50)
  }
  for (let i = 0; i < 400; i++) {
    const c = await client(r, { quiet: true })
    c.socket.send(Buffer.concat([Buffer.from([crypto.randomInt(3), crypto.randomInt(24)]), crypto.randomBytes(crypto.randomInt(80))]))
    if (i % 4 === 0) await sleep(1)
    setTimeout(() => c.socket.terminate(), 50)
  }
  await sleep(500)
  assert.equal(uncaught, 0)
  await serves(r)
})

test('another client of the relay cannot take over a key it does not hold', async () => {
  const r = await relay()
  const keyPair = Node.keyPair()
  const owner = await client(r)
  await owner.createServer(echo).listen(keyPair)
  const thief = await client(r, { quiet: true })
  thief.createServer(() => assert.fail('the thief was called')).listen({ publicKey: keyPair.publicKey, secretKey: Node.keyPair().secretKey }).catch(() => {})
  await within(thief.closed, 'the thief to lose its session')
  const conn = peer().connect(keyPair.publicKey)
  conn.write('mine')
  assert.equal(await first(conn, 'the echo'), 'mine')
})

test('a client over a limit loses its session; others go on', async () => {
  const r = await relay({ limits: { requestsPerMinute: 20, queries: 4, servers: 2, sessions: 12 } })
  const lost = async (what, use) => {
    const c = await client(r, { quiet: true })
    await c.ready()
    use(c._protocol, c)
    await within(c.closed, what)
  }
  await lost('too many queries at a time', p => { for (let id = 1; id < 7; id++) p.lookup.send({ id, topic: crypto.randomBytes(32) }) })
  await lost('too many servers', p => { for (let alias = 1; alias < 4; alias++) p.listen.send({ alias, publicKey: Node.keyPair().publicKey }) })
  const c = await client(r, { quiet: true })
  for (let i = 0; i < 25 && !c.destroyed; i++) { const q = c.lookup(crypto.randomBytes(32)); q.on('error', () => {}); await Promise.race([q.resume().finished().catch(() => {}), c.closed]) }
  await within(c.closed, 'too many requests in a minute')
  await serves(r)
})

test('too much traffic is slowed down, not buffered; a client that does not read is dropped', async () => {
  const r = await relay({ limits: { bytesPerSecond: 200_000, burstBytes: 400_000, unsentBytes: 100_000 } })
  const keyPair = Node.keyPair()
  const server = peer().createServer(conn => { conn.on('error', () => {}); conn.on('data', d => { got += d.length }) })
  let got = 0
  await server.listen(keyPair)
  const c = await client(r, { quiet: true })
  const out = c.connect(keyPair.publicKey)
  out.on('error', () => {})
  for (let i = 0; i < 14; i++) out.write(Buffer.alloc(50_000))
  const from = Date.now()
  await within((async () => { while (got < 700_000) await sleep(20) })(), 'all of it', 10_000)
  assert.ok(Date.now() - from > 800, `slowed down (${Date.now() - from} ms)`)
})

test('the password: needed, in no address, and a replaced one ends the sessions', async () => {
  let token = 't'
  const r = await relay({ token: () => token, limits: { checkMs: 200 } })
  const refused = (path, headers) => new Promise(resolve => { const s = new WebSocket(`ws://127.0.0.1:${r.port}${path}`, { headers }); s.on('unexpected-response', (_, res) => resolve(res.statusCode)); s.on('error', () => {}); s.on('open', () => resolve('open')) })
  assert.equal(await refused('/', {}), 404)
  assert.equal(await refused('/?token=t', {}), 404)
  assert.equal(await refused('/', { Authorization: 'Bearer x' }), 404)
  assert.equal((await fetch(`http://127.0.0.1:${r.port}/`)).status, 404)
  const c = await client(r, { quiet: true })
  await c.ready()
  token = 'new'
  await within(c.closed, 'the old session to end', 2_000)
})

// A first message of a peer, made by hand.
const noise = (server, payload) => new (require('hyperdht/lib/noise-wrap'))(DHT.keyPair(), server).send({ error: 0, firewall: 1, holepunch: null, addresses4: [], addresses6: [], udx: { reusableSocket: false, id: 1234, seq: 0 }, secretStream: {}, relayThrough: null, ...payload })
const { encode, decode } = require('compact-encoding')

test('nobody can have the relay send to an address in its own network', async () => {
  const dgram = require('node:dgram')
  const inside = dgram.createSocket('udp4')
  closing.push(() => inside.close())
  let got = 0
  inside.on('message', packet => { if (packet[0] === 0xff) got++ }) // a stream's packets; the stranger's own node also answers there
  await new Promise(resolve => inside.bind(0, '127.0.0.1', resolve))
  const { port } = inside.address()
  for (const allowed of [true, false]) { // allowed: the control
    got = 0
    const r = await startRelay({ currentToken: () => 't', bootstrap, limits: { address: to => allowed || to.port !== port } })
    closing.push(() => r.close())
    const c = await client(r)
    const keyPair = Node.keyPair()
    const server = c.createServer(conn => { conn.on('error', () => {}); conn.write('chosen by the client') })
    await server.listen(keyPair)
    const m = require('hyperdht/lib/messages')
    const { COMMANDS } = require('hyperdht/lib/constants')
    const value = encode(m.handshake, { mode: 2, noise: noise(keyPair.publicKey), peerAddress: { host: '127.0.0.1', port }, relayAddress: null })
    const p = peer()
    await p.ready()
    p.request({ command: COMMANDS.PEER_HANDSHAKE, target: require('../src/relay/dht/crypto.cjs').hash(keyPair.publicKey), value }, { host: '127.0.0.1', port: server.address().port }, { retry: false }).catch(() => {})
    await sleep(1_500)
    assert.equal(got > 0, allowed, allowed ? 'control' : 'it reached the inside')
    await r.close()
    await sleep(300)
  }
})

test('a packet that comes before the handshake is done waits for it', async () => {
  const dgram = require('node:dgram')
  const { noisePayload } = require('hyperdht/lib/messages')
  const r = await relay()
  const c = await client(r)
  const keyPair = Node.keyPair()
  const p = c._protocol
  const answer = p.listeners('noiseSend')
  p.removeAllListeners('noiseSend')
  const server = c.createServer(echo)
  let sent = 0
  p.on('noiseSend', async (message) => {
    const packet = Buffer.alloc(20)
    packet.set([0xff, 1])
    packet.writeUInt32LE(decode(noisePayload, message.payload).udx.id, 4)
    packet.writeUInt32LE(65536, 8)
    const socket = dgram.createSocket('udp4')
    socket.send(packet, server.address().port, '127.0.0.1', () => { sent++; socket.close() })
    await sleep(300)
    for (const fn of answer) fn(message)
  })
  await server.listen(keyPair)
  peer().connect(keyPair.publicKey).on('error', () => {})
  await sleep(1_500)
  assert.ok(sent > 0)
  assert.equal(uncaught, 0)
  await serves(r)
})

test('strangers who hold or flood connections do not cost the client its session', async () => {
  const r = await relay({ limits: { connections: 4, incoming: 6, bytesPerSecond: 300_000, burstBytes: 300_000 } })
  const c = await client(r)
  let lost = false
  c.closed.then(() => { lost = true })
  const keyPair = Node.keyPair()
  await c.createServer(conn => { conn.on('error', () => {}); conn.resume() }).listen(keyPair)
  const evil = peer()
  for (let i = 0; i < 12; i++) {
    const conn = evil.connect(keyPair.publicKey, { keyPair: DHT.keyPair() })
    conn.on('error', () => {})
    if (i < 3) conn.on('open', () => { const more = () => { while (!conn.destroying && conn.write(Buffer.alloc(60_000))); if (!conn.destroying) conn.once('drain', more) }; more() })
  }
  await sleep(1_500)
  // The client still makes connections of its own, and is told when it makes too many.
  const server = peer().createServer(echo)
  const other = DHT.keyPair()
  await server.listen(other)
  const out = c.connect(other.publicKey)
  out.write('mine')
  assert.equal(await first(out, 'the echo', 15_000), 'mine')
  const refused = []
  for (let i = 0; i < 20; i++) c.connect(DHT.keyPair().publicKey).on('error', err => refused.push(err.message))
  await within((async () => { while (!refused.length) await sleep(20) })(), 'a refusal')
  await sleep(3_000)
  assert.ok(!lost)
})

test('a refused upgrade gives its place back, even if the other side never closes', async () => {
  const net = require('node:net')
  const r = await relay({ limits: { sessions: 4 } }) // 8 connections
  const held = Array.from({ length: 12 }, () => {
    const s = net.connect({ port: r.port, host: '127.0.0.1', allowHalfOpen: true })
    s.on('error', () => {}).resume().write('GET / HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n')
    return s
  })
  await sleep(1_500)
  await (await client(r)).ready()
  for (const s of held) s.destroy()
})

test('the password never goes through a proxy in the clear', async () => {
  const http = require('node:http')
  const { RelaySwarm } = require('../src/relay/client.cjs')
  const r = await relay()
  const asked = []
  const proxy = http.createServer((req, res) => { asked.push(req.url); res.end() }).on('connect', (req, socket) => { asked.push(`CONNECT ${req.url} ${req.headers['proxy-authorization']}`); socket.end('HTTP/1.1 403 Forbidden\r\n\r\n') })
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
  closing.push(() => proxy.close())
  const env = { HTTP_PROXY: `http://127.0.0.1:${proxy.address().port}`, HTTPS_PROXY: `http://me:pass@127.0.0.1:${proxy.address().port}`, NO_PROXY: 'inside.test,.corp.test' }
  Object.assign(process.env, env)
  try {
    const answers = async (url) => { const s = new RelaySwarm(require('hyperswarm'), { url }); await sleep(400); const { responses } = s.dht.stats.requests; await s.destroy(); return responses }
    assert.equal(await answers(`ws://127.0.0.1:${r.port}#t`), 1)
    assert.deepEqual(asked, [])
    await answers('wss://inside.test#t')
    await answers('wss://a.corp.test#t')
    assert.deepEqual(asked, [])
    await answers('wss://outside.test#t')
    assert.ok(asked.every(a => a === `CONNECT outside.test:443 Basic ${Buffer.from('me:pass').toString('base64')}`) && asked.length > 0, asked.join())
  } finally {
    for (const name in env) delete process.env[name]
  }
})

test('a burst to a peer arrives whole, and a frame of any size', async () => {
  const r = await relay({ limits: { bytesPerSecond: 50e6, burstBytes: 100e6 } })
  let got = 0
  const server = peer().createServer(conn => { conn.on('error', () => {}); conn.on('data', d => { got += d.length }) })
  const keyPair = DHT.keyPair()
  await server.listen(keyPair)
  const c = await client(r)
  let lost = false
  c.closed.then(() => { lost = true })
  const out = c.connect(keyPair.publicKey)
  const errors = []
  out.on('error', err => errors.push(err.message))
  for (let i = 0; i < 100; i++) out.write(Buffer.alloc(50_000))
  out.write(Buffer.alloc(3_000_000))
  await within((async () => { while (got < 8_000_000) await sleep(20) })(), `all of it, got ${got} ${errors}`, 25_000)
  // One that takes nothing any more is given up; the others go on.
  const { spawn } = require('node:child_process')
  const code = `const DHT = require('hyperdht'); const s = new DHT({ bootstrap: ${JSON.stringify(bootstrap)} }).createServer(c => c.on('error', () => {}).resume()); const k = DHT.keyPair(); s.listen(k).then(() => console.log(k.publicKey.toString('hex')))`
  const child = spawn(process.execPath, ['-e', code], { cwd: new URL('..', import.meta.url), stdio: ['ignore', 'pipe', 'inherit'] })
  closing.push(() => child.kill('SIGKILL'))
  const key = await within(new Promise(resolve => child.stdout.once('data', d => resolve(Buffer.from(d.toString().trim(), 'hex')))), 'the other process')
  const stuck = c.connect(key)
  const failed = new Promise(resolve => stuck.on('error', resolve))
  await within(stuck.opened, 'it to connect')
  child.kill('SIGSTOP')
  for (let i = 0; i < 200; i++) stuck.write(Buffer.alloc(50_000))
  await within(failed, 'the stuck one to be given up', 20_000)
  got = 0
  out.write(Buffer.alloc(100_000))
  await within((async () => { while (got < 100_000) await sleep(20) })(), 'the other peer')
  assert.deepEqual(errors, [])
  assert.ok(!lost)
})

test('a slow peer makes its client wait, but not for ever, and does not cost it the session', async () => {
  const r = await relay({ limits: { bytesPerSecond: 50e6, burstBytes: 100e6, waitMs: 4_000 } })
  let got = 0
  const server = peer().createServer(conn => { conn.on('error', () => {}); conn.on('data', d => { got += d.length }) })
  const slow = DHT.keyPair()
  await server.listen(slow)
  const c = await client(r)
  let lost = false
  c.closed.then(() => { lost = true })
  const trickle = c.connect(slow.publicKey, { keyPair: Node.keyPair() })
  const failed = new Promise(resolve => trickle.on('error', resolve))
  await within(trickle.opened, 'the slow one')
  for (const stream of r.nodes.at(-1)._connections.values()) { // always some progress: 20 kB/s
    const write = stream._write.bind(stream)
    stream._write = (data, cb) => setTimeout(() => stream.destroying ? cb(null) : write(data, cb), data.byteLength / 20)
  }
  const other = c.connect(slow.publicKey, { keyPair: Node.keyPair() })
  other.on('error', () => {})
  await within(other.opened, 'the other')
  for (let i = 0; i < 60; i++) trickle.write(Buffer.alloc(50_000))
  const from = Date.now()
  await within(failed, 'the slow one to be given up', 15_000)
  assert.ok(Date.now() - from > 3_000)
  got = 0
  other.write(Buffer.alloc(100_000))
  await within((async () => { while (got < 100_000) await sleep(20) })(), 'the other one')
  assert.ok(!lost)
})

test('a proxy that does not answer: given up, tried again, nothing left open', async () => {
  const http = require('node:http')
  const { RelaySwarm } = require('../src/relay/client.cjs')
  let held = 0
  let asked = 0
  const proxy = http.createServer().on('connect', (req, socket) => { held++; asked++; socket.on('error', () => {}).on('end', () => socket.destroy()).on('close', () => held--).resume() })
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
  closing.push(() => proxy.close())
  process.env.HTTPS_PROXY = `http://127.0.0.1:${proxy.address().port}`
  try {
    const swarm = new RelaySwarm(require('hyperswarm'), { url: 'wss://relay.test#t' })
    await within((async () => { while (!asked) await sleep(20) })(), 'the proxy to be asked')
    assert.equal(held, 1)
    await within((async () => { while (asked < 2) await sleep(50) })(), 'a new try after the proxy did not answer', 20_000)
    assert.ok(held <= 1, `${held} held`)
    await swarm.destroy()
    await sleep(300)
    assert.equal(held, 0)
  } finally {
    delete process.env.HTTPS_PROXY
  }
})
