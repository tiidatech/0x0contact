import assert from 'assert'
import fs from 'fs'
import os from 'os'
import path from 'path'
import WebSocket from 'ws'

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-web-security-'))
process.env.HOME = tmpHome
process.env.USERPROFILE = tmpHome
process.env.APPDATA = tmpHome
process.env.ZX0_WEB_CHAT = 'off'

const identityStore = await import('../src/storage/identity.js')
const {
  authorizeWebSocketUpgrade,
  createWebSessionToken,
  startWebServer,
  withWebSession
} = await import('../src/web/server.js')

let passed = 0
let failed = 0

async function test(name, fn) {
  try {
    await fn()
    console.log(`  ✓ ${name}`)
    passed++
  } catch (error) {
    console.log(`  ✗ ${name}`)
    console.log(`    ${error.message}`)
    failed++
  }
}

function request(origin, protocols = '') {
  return {
    headers: {
      ...(origin ? { origin } : {}),
      ...(protocols ? { 'sec-websocket-protocol': protocols } : {})
    }
  }
}

function rejectedConnection(url, { origin, protocols = [] }) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, protocols, origin ? { origin } : {})
    ws.once('unexpected-response', (_request, response) => {
      response.resume()
      resolve(response.statusCode)
    })
    ws.once('open', () => {
      ws.close()
      reject(new Error('connection unexpectedly opened'))
    })
    ws.once('error', () => {})
  })
}

function acceptedConnection(url, { origin, protocols }) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, protocols, { origin })
    const timer = setTimeout(() => {
      ws.close()
      reject(new Error('timed out waiting for init'))
    }, 3000)
    ws.once('message', raw => {
      clearTimeout(timer)
      const message = JSON.parse(raw.toString())
      ws.close()
      resolve(message)
    })
    ws.once('error', error => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

console.log('\n── Web security')

await test('session token — 32-byte base64url and unique', () => {
  const first = createWebSessionToken()
  const second = createWebSessionToken()
  assert.match(first, /^[A-Za-z0-9_-]{43}$/)
  assert.notStrictEqual(first, second)
})

await test('session URL — token stays in fragment, never query', () => {
  const url = new URL(withWebSession('http://localhost:3000', 'secret-token'))
  assert.strictEqual(url.search, '')
  assert.strictEqual(url.hash, '#session=secret-token')
})

await test('upgrade authorization — requires exact origin and token', () => {
  const options = { sessionToken: 'right', port: 3000, lanIps: ['192.168.1.5'] }
  assert.strictEqual(authorizeWebSocketUpgrade(request(), options), false)
  assert.strictEqual(
    authorizeWebSocketUpgrade(request('http://localhost:3000', '0x0-v1'), options),
    false
  )
  assert.strictEqual(
    authorizeWebSocketUpgrade(request('http://evil.example:3000', '0x0-v1, 0x0-session.right'), options),
    false
  )
  assert.strictEqual(
    authorizeWebSocketUpgrade(request('http://localhost:3000/not-an-origin', '0x0-v1, 0x0-session.right'), options),
    false
  )
  assert.strictEqual(
    authorizeWebSocketUpgrade(request('http://192.168.1.5:3000', '0x0-v1, 0x0-session.wrong'), options),
    false
  )
  assert.strictEqual(
    authorizeWebSocketUpgrade(request('http://192.168.1.5:3000', '0x0-v1, 0x0-session.right'), options),
    true
  )
})

identityStore.save({ number: '0x0-123-4567-8901', createdAt: Date.now() })
const sessionToken = createWebSessionToken()
const { server, wss, port } = await startWebServer(0, { sessionToken })
const wsUrl = `ws://127.0.0.1:${port}`
const origin = `http://127.0.0.1:${port}`

try {
  await test('live WebSocket — missing token is rejected before init', async () => {
    const status = await rejectedConnection(wsUrl, { origin, protocols: ['0x0-v1'] })
    assert.strictEqual(status, 403)
  })

  await test('live WebSocket — missing Origin is rejected before init', async () => {
    const status = await rejectedConnection(wsUrl, {
      protocols: ['0x0-v1', `0x0-session.${sessionToken}`]
    })
    assert.strictEqual(status, 403)
  })

  await test('live WebSocket — authenticated same-origin client receives init', async () => {
    const message = await acceptedConnection(wsUrl, {
      origin,
      protocols: ['0x0-v1', `0x0-session.${sessionToken}`]
    })
    assert.strictEqual(message.event, 'init')
    assert.strictEqual(message.data.number, '0x0-123-4567-8901')
  })
} finally {
  for (const client of wss.clients) client.terminate()
  await new Promise(resolve => wss.close(resolve))
  await new Promise(resolve => server.close(resolve))
  fs.rmSync(tmpHome, { recursive: true, force: true })
}

console.log(`\nWeb security: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
