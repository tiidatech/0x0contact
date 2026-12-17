/**
 * A message reaches an address that was not online at first, without waiting for
 * Hyperswarm's own next look (10 minutes) or for a restart. Local hyperdht testnet.
 */
import assert from 'assert'
import fs from 'fs'
import os from 'os'
import path from 'path'
import createTestnet from 'hyperdht/testnet.js'
import { spawn, spawnSync } from 'child_process'
import { fileURLToPath } from 'url'
import { startAgent } from './mcp-client.mjs'

const CLI = fileURLToPath(new URL('../bin/c0x0.js', import.meta.url))
const root = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-first-'))
const testnet = await createTestnet(3)
const env = { ZX0_TEST_BOOTSTRAP: testnet.bootstrap.map(n => `${n.host}:${n.port}`).join(','), ZX0_WEB_CHAT: 'off' }
const agents = []
const start = async name => { const home = path.join(root, name); fs.mkdirSync(home, { recursive: true }); const a = await startAgent(name, { home, env }); agents.push(a); return a }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

let failed = 0
async function test(name, fn) {
  const t = Date.now()
  try { await fn(); console.log(`  ✓ ${name} (${Date.now() - t} ms)`) } catch (e) { failed++; console.log(`  ✗ ${name}\n    ${e.stack}`) }
}
async function arrives(agent, content, ms) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const r = await agent.call('wait_for_message', { timeout_seconds: Math.max(1, Math.ceil((end - Date.now()) / 1000)) })
    if (JSON.stringify(r).includes(content)) return
  }
  throw new Error(`"${content}" did not arrive within ${ms} ms`)
}

const sender = await start('sender')

await test('the first look finds nobody: it keeps looking', async () => {
  let b = await start('b')
  const { address } = await b.call('create_pin', {})
  await b.stop({ keepHome: true })
  await sleep(1000)
  assert.equal((await sender.call('send_message', { to: address, content: 'early', wait_seconds: 1 })).status, 'queued')
  b = await start('b')
  await arrives(b, 'early', 30_000)
})

await test('chat started before the other side is online connects soon after', async () => {
  let c = await start('c')
  const { address } = await c.call('create_pin', {})
  await c.stop({ keepHome: true })
  const home = path.join(root, 'chat')
  fs.mkdirSync(home)
  const options = { env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, ...env } }
  spawnSync(process.execPath, [CLI, 'init'], options)
  const chat = spawn(process.execPath, [CLI, 'chat', address], options)
  let out = ''
  for (const stream of [chat.stdout, chat.stderr]) stream.on('data', d => { out += d })
  await sleep(3000)
  c = await start('c')
  const end = Date.now() + 30_000
  const connected = () => out.split(':help').length > 2 // the header: after 3 s of waiting, and when connected
  while (!connected() && Date.now() < end) await sleep(100)
  assert.ok(connected(), out)
  chat.stdin.write('typed\n')
  await arrives(c, 'typed', 10_000)
  chat.kill()
})

for (const a of agents) await Promise.resolve(a.stop({ keepHome: true })).catch(() => {})
await testnet.destroy()
fs.rmSync(root, { recursive: true, force: true })
console.log(failed ? `\n${failed} failed` : '\nfirst contact: ok')
process.exit(failed ? 1 : 0)
