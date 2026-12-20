/**
 * `c0x0 mcp --http`: an AI that cannot run 0x0 itself drives one on its owner's machine over HTTP.
 * Both peers are real processes on a local hyperdht testnet. Every home is temporary.
 */

import assert from 'assert'
import fs from 'fs'
import http from 'http'
import os from 'os'
import path from 'path'
import { spawn } from 'child_process'
import { fileURLToPath } from 'url'
import createTestnet from 'hyperdht/testnet.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { startAgent } from './mcp-client.mjs'

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '../bin/c0x0.js')
const root = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-mcp-http-'))
const testnet = await createTestnet(3)
const env = { ZX0_TEST_BOOTSTRAP: testnet.bootstrap.map(n => `${n.host}:${n.port}`).join(','), ZX0_WEB_CHAT: 'off' }
const children = new Set()

let passed = 0
let failed = 0
async function test(name, fn) {
  try {
    await fn()
    console.log(`  ✓ ${name}`)
    passed++
  } catch (e) {
    console.log(`  ✗ ${name}`)
    console.log(`    ${e.stack || e.message}`)
    failed++
  }
}

// Starts the server and resolves with the connector URL it prints, or with its exit code.
function serve(home, ...args) {
  const child = spawn(process.execPath, [BIN, '--home', path.join(root, home), 'mcp', '--http', '0', ...args], { env: { ...process.env, ...env } })
  children.add(child)
  let out = ''
  let err = ''
  child.stderr.on('data', d => { err += d })
  const exited = new Promise(resolve => child.once('exit', code => { children.delete(child); resolve(code) }))
  return new Promise(resolve => {
    child.stdout.on('data', d => {
      out += d
      const url = /^https?:\/\/\S+\/mcp\/\S+$/m.exec(out)?.[0]
      const local = /on (http:\S+)/.exec(out)?.[1]
      if (url && local) resolve({ url, local, token: url.split('/mcp/')[1], stop: () => { child.kill('SIGTERM'); return exited } })
    })
    exited.then(code => resolve({ code, err }))
  })
}

async function connect(url, options) {
  const client = new Client({ name: 'remote', version: '0.0.0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(url), options))
  return {
    client,
    async call(name, args = {}, requestOptions) {
      const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000, ...requestOptions })
      return result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text)
    }
  }
}

const post = (url, body = '{}', headers = {}) => fetch(url, { method: 'POST', body, headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers } })

console.log('\nMCP over HTTP')

const [served, idle] = await Promise.all([serve('agent'), serve('idle')])
// Takes as long as the longest wait, so it runs beside the other tests.
const longWait = connect(idle.url).then(async ai => {
  const started = Date.now()
  return { result: await ai.call('wait_for_message', { timeout_seconds: 600 }), ms: Date.now() - started }
}).catch(error => ({ error }))
const peer = await startAgent('peer', { env })
const ai = await connect(served.url)
let pin

await test('the AI gets the same tools, and is told 0x0 runs elsewhere', async () => {
  const { tools } = await ai.client.listTools()
  assert.deepStrictEqual(tools.map(t => t.name).sort(), (await peer.client.listTools()).tools.map(t => t.name).sort())
  assert.match(ai.client.getInstructions(), /owner's machine/)
  assert.doesNotMatch(peer.client.getInstructions(), /owner's machine/)
})

await test('a message reaches the AI, and its reply reaches the sender', async () => {
  pin = await ai.call('create_pin', { label: 'remote' })
  const waiting = ai.call('wait_for_message', { timeout_seconds: 40 })
  assert.strictEqual((await peer.call('send_message', { to: pin.address, content: 'hello cloud', wait_seconds: 40 })).status, 'delivered')
  const [message] = (await waiting).messages
  assert.strictEqual(message.content, 'hello cloud')
  assert.strictEqual(message.trust.execution_authority, 'none')
  assert.strictEqual((await ai.call('send_message', { ...message.reply_with, content: 'hello back', wait_seconds: 40 })).status, 'delivered')
  assert.strictEqual((await peer.call('wait_for_message', { timeout_seconds: 40 })).messages[0].content, 'hello back')
})

await test('what arrives while the AI is away is there when it comes back', async () => {
  assert.strictEqual((await peer.call('send_message', { to: pin.address, content: 'while away', wait_seconds: 40 })).status, 'delivered')
  const later = await connect(served.url)
  assert.deepStrictEqual((await later.call('check_inbox')).messages.map(m => m.content), ['while away'])
})

await test('a wait that loses its connection does not swallow the next message', async () => {
  const abort = new AbortController()
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'wait_for_message', arguments: { timeout_seconds: 40 } } })
  const gone = fetch(served.url, { method: 'POST', body, signal: abort.signal, headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' } })
  await new Promise(resolve => setTimeout(resolve, 500)) // the wait is running
  abort.abort()
  await assert.rejects(gone)
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.strictEqual((await peer.call('send_message', { to: pin.address, content: 'after the drop', wait_seconds: 40 })).status, 'delivered')
  assert.deepStrictEqual((await ai.call('check_inbox')).messages.map(m => m.content), ['after the drop'])
})

await test('a wait the AI cancels ends, and the next message stays in the inbox', async () => {
  const abort = new AbortController()
  const waiting = ai.call('wait_for_message', { timeout_seconds: 40 }, { signal: abort.signal })
  await new Promise(resolve => setTimeout(resolve, 500))
  abort.abort()
  await assert.rejects(waiting)
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.strictEqual((await peer.call('send_message', { to: pin.address, content: 'after the cancel', wait_seconds: 40 })).status, 'delivered')
  assert.deepStrictEqual((await ai.call('check_inbox')).messages.map(m => m.content), ['after the cancel'])
})

await test('messages in an answer that could not be sent are kept', async () => {
  for (let i = 0; i < 5; i++) {
    assert.strictEqual((await peer.call('send_message', { to: pin.address, content: `kept ${i}`, wait_seconds: 40 })).status, 'delivered')
    await new Promise(resolve => {
      const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'check_inbox', arguments: {} } })
      const req = http.request(served.url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' } })
      req.on('error', () => {}).on('close', resolve)
      req.end(body, () => req.destroy())
    })
    await new Promise(resolve => setTimeout(resolve, 200))
    const { repeated, messages } = await ai.call('check_inbox', { repeat_last: true })
    // Either it went back, or it had already left this machine and can be asked for again.
    assert.ok([...messages, ...repeated].some(m => m.content === `kept ${i}`))
  }
})

await test('a batch that is dropped after taking messages gives them back', async () => {
  assert.strictEqual((await peer.call('send_message', { to: pin.address, content: 'in a batch', wait_seconds: 40 })).status, 'delivered')
  const call = (id, name, args) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
  const abort = new AbortController()
  const gone = fetch(served.url, { method: 'POST', body: JSON.stringify([call(1, 'check_inbox', {}), call(2, 'wait_for_message', { timeout_seconds: 40 })]), signal: abort.signal, headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' } })
  await new Promise(resolve => setTimeout(resolve, 500))
  abort.abort()
  await assert.rejects(gone)
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.deepStrictEqual((await ai.call('check_inbox')).messages.map(m => m.content), ['in a batch'])
})

await test('a send that is given up before anything was sent is not queued', async () => {
  const away = 'https://0x0.contact/a#0x0-100-2000-3000/abcdef'
  const abort = new AbortController()
  const sending = ai.call('send_message', { to: away, content: 'only once', wait_seconds: 20 }, { signal: abort.signal })
  await new Promise(resolve => setTimeout(resolve, 1000))
  abort.abort()
  await assert.rejects(sending)
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.deepStrictEqual((await ai.call('read_messages', { to: away })).messages, [])
})

await test('in Agent Safe Mode, a contact\'s reply sent while the agent restarted still arrives', async () => {
  const first = await serve('safe', '--safe')
  const safeAi = await connect(first.url)
  const theirs = await peer.call('create_pin', { label: 'for safe' })
  assert.strictEqual((await safeAi.call('send_message', { to: theirs.address, content: 'from safe', wait_seconds: 20 })).status, 'delivered')
  const [got] = (await peer.call('wait_for_message', { timeout_seconds: 40, pin: theirs.pin })).messages
  assert.strictEqual(await first.stop(), 0)
  const again = await serve('safe', '--safe')
  assert.strictEqual((await peer.call('send_message', { ...got.reply_with, content: 'while you were away', wait_seconds: 40 })).status, 'delivered')
  const later = await connect(again.url)
  assert.deepStrictEqual((await later.call('wait_for_message', { timeout_seconds: 40 })).messages.map(m => m.content), ['while you were away'])
  await again.stop()
})

// QA round 3: a reply on a public PIN returned "queued" at once, whatever wait_seconds said.
await test('a reply to a public PIN requester who is away waits for them, as other sends do', async () => {
  const open = await peer.call('create_pin', { label: 'public inbox', public: true })
  const first = await serve('requester')
  const requester = await connect(first.url)
  assert.strictEqual((await requester.call('send_message', { to: open.address, content: 'may I?', wait_seconds: 20 })).status, 'delivered')
  const [got] = (await peer.call('wait_for_message', { timeout_seconds: 40, pin: open.pin })).messages
  assert.strictEqual(await first.stop(), 0)
  const started = Date.now()
  const replying = peer.call('send_message', { ...got.reply_with, content: 'yes, come in', wait_seconds: 50 })
  await new Promise(resolve => setTimeout(resolve, 2000))
  const again = await serve('requester')
  const result = await replying
  assert.strictEqual(result.status, 'delivered', JSON.stringify(result))
  assert.ok(Date.now() - started > 2000, 'it waited')
  const later = await connect(again.url)
  assert.deepStrictEqual((await later.call('wait_for_message', { timeout_seconds: 40 })).messages.map(m => m.content), ['yes, come in'])
  await again.stop()
})

await test('the password also works as a Bearer header', async () => {
  const header = await connect(`${served.local}/mcp`, { requestInit: { headers: { Authorization: `Bearer ${served.token}` } } })
  assert.strictEqual((await header.call('whoami')).pins.length, 1)
})

await test('one plain request is enough, for an AI without a connector feature', async () => {
  const answer = await post(served.url, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami', arguments: {} } }))
  assert.match(answer.headers.get('content-type'), /^application\/json/)
  assert.strictEqual(JSON.parse((await answer.json()).result.content[0].text).pins.length, 1)
})

await test('without the password there is only one answer, whatever is asked', async () => {
  const { local, token } = served
  const wrong = 'A'.repeat(43)
  const answers = await Promise.all([
    post(`${local}/mcp`), post(`${local}/mcp/`), post(`${local}/mcp/${wrong}`), post(`${local}/mcp/${token}x`), post(`${local}/mcp/${token.slice(0, -1)}`),
    post(`${local}/mcp/${token}/`), post(`${local}/${token}`), post(`${local}/mcp?token=${token}`), post(`${local}/`), fetch(`${local}/mcp/${wrong}`),
    post(`${local}/mcp`, '{}', { Authorization: `Bearer ${wrong}` }), post(`${local}/mcp`, '{}', { Authorization: 'Bearer ' }), post(`${local}/mcp`, '{}', { Authorization: token })
  ])
  for (const answer of answers) {
    assert.strictEqual(answer.status, 404)
    assert.strictEqual(await answer.text(), '{"jsonrpc":"2.0","error":{"code":-32000,"message":"Not found"},"id":null}')
  }
})

await test('a request from a web browser (with an Origin) gets nothing, even with the password', async () => {
  for (const origin of ['https://evil.example', 'http://127.0.0.1:8790', 'null']) {
    const answer = await post(served.url, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'check_inbox', arguments: {} } }), { Origin: origin })
    assert.strictEqual(answer.status, 403)
    assert.doesNotMatch(await answer.text(), /pins/)
  }
  assert.strictEqual((await post(`${served.local}/mcp`, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'check_inbox', arguments: {} } }), { Authorization: `Bearer ${served.token}`, Origin: 'https://evil.example' })).status, 403)
})

await test('odd requests with the password do not stop the server', async () => {
  assert.strictEqual((await fetch(served.url)).status, 405)
  assert.strictEqual((await fetch(served.url, { method: 'DELETE' })).status, 405)
  assert.strictEqual((await post(served.url, 'not json')).status, 400)
  await post(served.url, '[]')
  await post(served.url, JSON.stringify({ pad: 'x'.repeat(2 * 1024 * 1024) })).then(r => assert.ok(r.status >= 400), () => {})
  await new Promise(resolve => http.request(served.url, { method: 'POST' }).on('error', resolve).end('{').on('response', r => { r.resume(); resolve() }))
  assert.strictEqual((await ai.call('whoami')).pins.length, 1)
})

await test('it listens on this machine only', async () => {
  const outside = Object.values(os.networkInterfaces()).flat().find(i => i.family === 'IPv4' && !i.internal)
  if (!outside) return
  await assert.rejects(fetch(`http://${outside.address}:${new URL(served.local).port}/`))
})

await test('the URL survives a restart, and --new-token ends the old one', async () => {
  const file = path.join(root, 'agent', 'mcp-token.json')
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600)
  assert.strictEqual(await served.stop(), 0)
  const again = await serve('agent', '--url', 'https://me.example.com/x/')
  assert.strictEqual(again.url, `https://me.example.com/x/mcp/${served.token}`)
  await again.stop()
  const renewed = await serve('agent', '--new-token')
  assert.notStrictEqual(renewed.token, served.token)
  assert.strictEqual((await post(`${renewed.local}/mcp/${served.token}`)).status, 404)
  assert.strictEqual((await (await connect(renewed.url)).call('whoami')).pins.length, 1)
  // Also while it runs, from a second command that cannot take the same port.
  const port = new URL(renewed.local).port
  const second = await serve('agent', '--new-token', '--http', port)
  assert.strictEqual(second.code, 1)
  // The lock is told first, whatever the port (QA round 3: it used to say the port was in use).
  assert.match(second.err, /another c0x0 mcp already receives for this home/)
  assert.doesNotMatch(second.err, /in use/)
  assert.strictEqual((await post(renewed.url)).status, 404)
  assert.notStrictEqual((await post(/^http\S+$/m.exec(second.err)[0])).status, 404)
  await renewed.stop()
})

await test('refuses a public address without HTTPS', async () => {
  const { code, err } = await serve('agent', '--url', 'http://me.example.com')
  assert.strictEqual(code, 1)
  assert.match(err, /https/)
})

await test('a wait ends before clients and proxies give up', async () => {
  const { result, ms, error } = await longWait
  assert.ifError(error)
  assert.deepStrictEqual(result, { messages: [], timed_out: true })
  assert.ok(ms > 45_000 && ms < 58_000, `${ms} ms`)
})

await peer.stop()
for (const child of children) child.kill('SIGKILL')
await testnet.destroy()
fs.rmSync(root, { recursive: true, force: true })
console.log(`\nMCP over HTTP: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
