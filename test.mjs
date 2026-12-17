#!/usr/bin/env node
// Two peers inside this one process talk to each other only through public Nostr relays. It sends
// random test data, about 70 small events per relay, reads and writes no files, and prints no address or key.
import crypto from 'node:crypto'
import { Relay, event } from './nostr.mjs'
import { PublicSwarm, stats } from './swarm.mjs'

const RELAYS = ['nos.lol', 'relay.primal.net', 'nostr.mom', 'offchain.pub', 'relay.nostr.net']
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const within = (promise, ms) => Promise.race([promise, sleep(ms).then(() => null)])
const lines = []
const say = line => { lines.push(line); console.log(line) }

say('0x0 public relay test 0.0.1')
say(`node ${process.version}, ${process.platform} ${process.arch}, proxy ${process.env.HTTPS_PROXY || process.env.https_proxy ? 'set' : 'not set'}`)

// 1. Each relay alone.
const to = crypto.randomBytes(32).toString('hex')
const usable = []
await Promise.all(RELAYS.map(async (host) => {
  const listen = new Relay('wss://' + host, to), write = new Relay('wss://' + host)
  const refused = new Set(), sent = new Map(), took = []
  let problem = null
  for (const relay of [listen, write]) relay.on('problem', why => { problem = why })
  write.on('no', (_, why) => refused.add(String(why).slice(0, 80)))
  listen.on('event', e => { if (sent.has(e.id)) { took.push(Date.now() - sent.get(e.id)); sent.delete(e.id) } })
  const ready = await within(Promise.all([listen, write].map(relay => new Promise(resolve => relay.once('ready', () => resolve(true))))), 15_000)
  for (let i = 0; ready && i < 5; i++) {
    const e = event(to, crypto.randomBytes(300).toString('base64'))
    sent.set(e.id, Date.now())
    write.send(e)
    await sleep(1_000)
  }
  if (ready) await sleep(3_000)
  took.sort((a, b) => a - b)
  if (took.length === 5) usable.push({ host, ms: took[2] })
  say(`relay ${host}: ${ready ? `${took.length} of 5 arrived, median ${took[took.length >> 1] ?? '-'} ms` : `no connection (${problem ?? 'timeout'})`}${refused.size ? `, refused: ${[...refused].join('; ')}` : ''}`)
  listen.close()
  write.close()
}))

// 2. An end-to-end encrypted conversation over the three fastest.
const relays = usable.sort((a, b) => a.ms - b.ms).slice(0, 3).map(r => r.host)
if (!relays.length) say('conversation: not tried, no relay works from here')
else {
  const topic = crypto.randomBytes(32)
  const [a, b] = [0, 1].map(() => new PublicSwarm({ seed: crypto.randomBytes(32), relays }))
  let heard = () => {}
  let connections = 0
  let got = 0
  a.on('connection', conn => conn.on('data', data => conn.write(data)))
  const from = Date.now()
  const connected = new Promise(resolve => b.on('connection', conn => { connections++; conn.on('data', data => { got += data.length; heard() }); resolve(conn) }))
  await a.join(topic, { server: true }).flushed()
  b.join(topic, { server: false, client: true })
  const conn = await within(connected, 60_000)
  say(`conversation over ${relays.join(', ')}: ${conn ? `connected in ${Date.now() - from} ms` : 'NOT connected in 60 s'}`)
  const echo = async (bytes) => {
    got = 0
    const at = Date.now()
    const back = new Promise(resolve => { heard = () => { if (got >= bytes) resolve(Date.now() - at) } })
    conn.write(crypto.randomBytes(bytes))
    return await within(back, 30_000) ?? 'lost'
  }
  if (conn) {
    const times = []
    for (let i = 0; i < 8; i++) times.push(await echo(200))
    say(`there and back, 200 bytes: ${times.join(' ')} ms`)
    say(`there and back, 60 kB: ${await echo(60_000)} ms`)
    console.log('(quiet for 100 seconds...)')
    await sleep(100_000)
    say(`after 100 quiet seconds: ${await echo(200)} ms, connections ${connections}, sent again ${stats.resent}`)
  }
  await Promise.all([a.destroy(), b.destroy()])
}
console.log('\n---- please copy from here ----\n' + lines.join('\n') + '\n---- to here ----')
process.exit(0)
