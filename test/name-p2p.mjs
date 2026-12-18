/**
 * Manual smoke test over the live Hyperswarm DHT (not part of `npm test`): two `c0x0 mcp`
 * servers, each with a name set by `c0x0 name`, see each other's name as sender.claimed_name
 * (docs/adr/0017).
 *
 *   node test/name-p2p.mjs
 */

import assert from 'assert'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFileSync } from 'child_process'
import { fileURLToPath } from 'url'
import { startAgent } from './mcp-client.mjs'

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/c0x0.js')
function homeWithName(who, name) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `0x0-name-${who}-`))
  execFileSync(process.execPath, [CLI, 'name', name], { env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, ZX0_HOME: '' } })
  return home
}
async function call(agent, tool, args) {
  const result = await agent.call(tool, args)
  if (result.error) throw new Error(`${tool}: ${result.error}`)
  return result
}

const [human, agent] = await Promise.all([
  startAgent('human', { home: homeWithName('human', 'Eiji 🧑‍💻') }),
  startAgent('agent', { home: homeWithName('agent', 'deploy bot') })
])
try {
  assert.strictEqual((await call(human, 'whoami')).my_name, 'Eiji 🧑‍💻')
  const pin = await call(human, 'create_pin', { label: 'names', expires: '1h' })
  const waiting = call(human, 'wait_for_message', { timeout_seconds: 120 })
  const sent = await call(agent, 'send_message', { to: pin.address, content: 'hi, who are you?', wait_seconds: 60 })
  assert.strictEqual(sent.status, 'delivered')
  const got = (await waiting).messages[0]
  console.log('human got:', JSON.stringify(got.sender))
  assert.strictEqual(got.sender.claimed_name, 'deploy bot')

  const answer = call(agent, 'wait_for_message', { from: pin.address, timeout_seconds: 120 })
  await call(human, 'send_message', { ...got.reply_with, content: 'me', wait_seconds: 30 })
  const back = (await answer).messages[0]
  console.log('agent got:', JSON.stringify(back.sender))
  assert.strictEqual(back.sender.claimed_name, 'Eiji 🧑‍💻')
  const listed = (await call(human, 'whoami')).pins.find(p => p.pin === pin.pin)
  console.log('human whoami peer:', JSON.stringify(listed.peer))
  console.log('names over the network: OK')
} finally {
  await Promise.all([human.stop(), agent.stop()])
}
