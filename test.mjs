#!/usr/bin/env node
// Two peers inside this one process talk to each other only through public Nostr relays. First it looks
// which relays can be reached from here at all; only the fastest of those get random test data, about
// 60 small events each. Reads and writes no files, and prints no address or key.
import crypto from 'node:crypto'
import { Relay, event } from './nostr.mjs'
import { PublicSwarm, stats } from './swarm.mjs'

// Public relays that took this kind of event without payment or login on 2026-12-17.
const RELAYS = `relay.primal.net nos.lol nostr.mom offchain.pub relay.nostr.net relay.snort.social temp.iris.to vault.iris.to
  nostr-01.yakihonne.com relay.satlantis.io relay.wasabiwallet.io nostr.bitcoiner.social relay.mostro.network relay.lightning.pub
  relay.routstr.com relay.layer.systems relay.angor.io nostr.data.haus purplerelay.com relay.chorus.community yabu.me`.split(/\s+/)
const CONNECT_MS = 30_000
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const within = (promise, ms) => Promise.race([promise, sleep(ms).then(() => null)])
const lines = []
const say = line => { lines.push(line); console.log(line) }

say('0x0 public relay test 0.0.3')
say(`node ${process.version}, ${process.platform} ${process.arch}, proxy ${process.env.HTTPS_PROXY || process.env.https_proxy ? 'set' : 'not set'}`)

// 1. Which can be reached? Connects and sends nothing. Three at a time, as a proxy may limit them.
const open = []
const refused = new Map() // reason -> hosts
const todo = [...RELAYS]
await Promise.all(Array.from({ length: 3 }, async () => {
  for (let host; (host = todo.shift());) {
    const relay = new Relay('wss://' + host)
    let problem = 'no answer'
    relay.on('problem', why => { problem = why.replaceAll(host, '<host>').replace(/\d+\.\d+\.\d+\.\d+/g, '<ip>') })
    const ok = await within(Promise.race([new Promise(resolve => relay.once('ready', () => resolve(true))), new Promise(resolve => relay.once('problem', () => resolve(false)))]), CONNECT_MS)
    if (ok) { open.push({ host, relay, ms: relay.openMs }); console.log(`  reached ${host} in ${relay.openMs} ms`) } else { relay.close(); refused.set(problem, [...refused.get(problem) ?? [], host]) }
  }
}))
open.sort((a, b) => a.ms - b.ms)
say(`reached ${open.length} of ${RELAYS.length}: ${open.map(r => `${r.host} ${r.ms} ms`).join(', ') || 'none'}`)
for (const [why, hosts] of refused) say(`not reached (${why}): ${hosts.join(', ')}`)

// 2. Do events arrive? The fastest five.
const usable = []
await Promise.all(open.slice(0, 5).map(async ({ host, relay }) => {
  const to = crypto.randomBytes(32).toString('hex'), sent = new Map(), took = []
  let no = ''
  relay.on('no', (_, why) => { no = String(why).slice(0, 80) })
  const heard = await within(relay.listen(to, e => { if (sent.has(e.id)) { took.push(Date.now() - sent.get(e.id)); sent.delete(e.id) } }), 15_000)
  for (let i = 0; heard && i < 3; i++) {
    const e = event(to, crypto.randomBytes(300).toString('base64'))
    sent.set(e.id, Date.now())
    relay.send(e)
    await sleep(1_000)
  }
  if (heard) await sleep(4_000)
  took.sort((a, b) => a - b)
  if (took.length === 3) usable.push({ host, ms: took[1] })
  say(`events over ${host}: ${heard ? `${took.length} of 3, median ${took[took.length >> 1] ?? '-'} ms` : 'no answer to the subscription'}${no ? `, refused: ${no}` : ''}`)
}))
for (const { relay } of open) relay.close()

// 3. An end-to-end encrypted conversation over the fastest three.
const relays = usable.sort((a, b) => a.ms - b.ms).slice(0, 3).map(r => r.host)
if (!relays.length) say('conversation: not tried, no relay works from here')
else {
  const topic = crypto.randomBytes(32)
  const from = Date.now()
  const since = () => `${Date.now() - from} ms`
  const [a, b] = [0, 1].map(() => new PublicSwarm({ seed: crypto.randomBytes(32), relays }))
  const times = []
  const drops = []
  for (const [name, side] of [['first', a], ['second', b]]) for (const relay of side.relays) {
    relay.once('ready', () => times.push(`${name} side ${relay.url.slice(6)} ${relay.openMs} ms`))
    let up = 0
    relay.on('ready', () => { up = Date.now() })
    relay.on('down', () => { if (up) drops.push(Math.round((Date.now() - up) / 1000)) })
  }
  let heard = () => {}
  let connections = 0
  let got = 0
  a.on('connection', conn => conn.on('data', data => conn.write(data)))
  const connected = new Promise(resolve => b.on('connection', conn => { connections++; conn.on('data', data => { got += data.length; heard() }); resolve(conn) }))
  await within(a.join(topic, { server: true }).flushed(), 60_000)
  const listening = since()
  b.join(topic, { server: false, client: true })
  const conn = await within(connected, 90_000)
  say(`conversation over ${relays.join(', ')}: listening after ${listening}, ${conn ? `connected after ${since()}` : 'NOT connected in 90 s'}`)
  say(`  connections opened: ${times.join(', ')}; sent again ${stats.resent}`)
  const echo = async (bytes) => {
    got = 0
    const at = Date.now()
    const back = new Promise(resolve => { heard = () => { if (got >= bytes) resolve(Date.now() - at) } })
    conn.write(crypto.randomBytes(bytes))
    return await within(back, 30_000) ?? 'lost'
  }
  if (conn) {
    const trips = []
    for (let i = 0; i < 6; i++) trips.push(await echo(200))
    say(`there and back, 200 bytes: ${trips.join(' ')} ms`)
    say(`there and back, 60 kB: ${await echo(60_000)} ms`)
    console.log('(quiet for 100 seconds...)')
    await sleep(100_000)
    say(`after 100 quiet seconds: ${await echo(200)} ms, connections ${connections}, sent again ${stats.resent}`)
    console.log('(quiet for 200 seconds more...)')
    await sleep(200_000)
    say(`after 200 more: ${await echo(200)} ms, connections ${connections}, sent again ${stats.resent}`)
    say(`relay connections lost and made again: ${drops.length}${drops.length ? `, after ${[...new Set(drops)].sort((x, y) => x - y).join(', ')} s` : ''}`)
  }
  await Promise.all([a.destroy(), b.destroy()])
}
console.log('\n---- please copy from here ----\n' + lines.join('\n') + '\n---- to here ----')
process.exit(0)
