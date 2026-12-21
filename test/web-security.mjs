import assert from 'assert'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import WebSocket from 'ws'
import { spawn } from 'child_process'
import { fileURLToPath } from 'url'

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-web-security-'))
process.env.HOME = tmpHome
process.env.USERPROFILE = tmpHome
process.env.APPDATA = tmpHome
process.env.ZX0_WEB_CHAT = 'off'

const identityStore = await import('../src/storage/identity.js')
const {
  allowedHost,
  authorizeWebSocketUpgrade,
  createLanSessions,
  createLinkCodes,
  createWebSessionToken,
  getLanIps,
  isAllowedWebSocketOrigin,
  startWebServer,
  withWebCode,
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

function request(origin, protocols = '', { host, remoteAddress } = {}) {
  return {
    headers: {
      ...(origin ? { origin } : {}),
      ...(host ? { host } : {}),
      ...(protocols ? { 'sec-websocket-protocol': protocols } : {})
    },
    ...(remoteAddress ? { socket: { remoteAddress } } : {})
  }
}

// One plain HTTP request to the server, with exactly the headers given (Host included).
function fetchRaw(port, { method = 'GET', path: target = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: target, headers, agent: false }, (res) => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }))
    })
    req.on('error', reject)
    req.end(body)
  })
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
  const options = { sessionToken: 'right', lanToken: 'lan-right', port: 3000, lanIps: ['192.168.1.5'] }
  const local = 'http://127.0.0.1:3000'
  assert.strictEqual(authorizeWebSocketUpgrade(request(), options), false)
  assert.strictEqual(authorizeWebSocketUpgrade(request(local, '0x0-v1'), options), false)
  assert.strictEqual(authorizeWebSocketUpgrade(request('http://evil.example:3000', '0x0-v1, 0x0-session.right'), options), false)
  assert.strictEqual(authorizeWebSocketUpgrade(request(`${local}/not-an-origin`, '0x0-v1, 0x0-session.right'), options), false)
  assert.strictEqual(authorizeWebSocketUpgrade(request(local, '0x0-v1, 0x0-session.wrong'), options), false)
  assert.strictEqual(authorizeWebSocketUpgrade(request(local, '0x0-v1, 0x0-session.right'), options), true)
})

await test('"localhost" is not this server: it may be another program on ::1', () => {
  const options = { sessionToken: 'right', port: 3000 }
  assert.strictEqual(isAllowedWebSocketOrigin('http://localhost:3000', options), false)
  assert.strictEqual(authorizeWebSocketUpgrade(request('http://localhost:3000', '0x0-v1, 0x0-session.right'), options), false)
  assert.strictEqual(authorizeWebSocketUpgrade(request('http://[::1]:3000', '0x0-v1, 0x0-session.right'), options), false)
  assert.strictEqual(allowedHost('localhost:3000', options), null)
  assert.strictEqual(allowedHost('127.0.0.1:3000', options), '127.0.0.1')
  assert.strictEqual(allowedHost('127.0.0.1:3001', options), null)
  assert.strictEqual(allowedHost('127.0.0.1', options), null)
  // A name that a page elsewhere pointed at this machine: its Host header is not ours.
  assert.strictEqual(authorizeWebSocketUpgrade(request('http://127.0.0.1:3000', '0x0-v1, 0x0-session.right', { host: 'rebind.example:3000' }), options), false)
})

await test('port 80: browsers leave the port out of Host and Origin, and the page still answers', () => {
  const options = { sessionToken: 'right', lanTokens: ['lan'], port: 80, lanIps: ['192.168.1.5'] }
  assert.strictEqual(allowedHost('127.0.0.1', options), '127.0.0.1')
  assert.strictEqual(allowedHost('127.0.0.1:80', options), '127.0.0.1')
  assert.strictEqual(allowedHost('192.168.1.5', options), '192.168.1.5')
  assert.strictEqual(allowedHost('localhost', options), null)
  assert.strictEqual(allowedHost('rebind.example', options), null)
  assert.strictEqual(allowedHost('127.0.0.1:8080', options), null)
  assert.strictEqual(isAllowedWebSocketOrigin('http://127.0.0.1', options), true)
  assert.strictEqual(isAllowedWebSocketOrigin('http://127.0.0.1:80', options), true)
  assert.strictEqual(isAllowedWebSocketOrigin('http://127.0.0.1:3000', options), false)
  assert.strictEqual(isAllowedWebSocketOrigin('https://127.0.0.1', options), false)
  assert.strictEqual(isAllowedWebSocketOrigin('http://localhost', options), false)
  const proto = '0x0-v1, 0x0-session.right'
  assert.strictEqual(authorizeWebSocketUpgrade(request('http://127.0.0.1', proto, { host: '127.0.0.1', remoteAddress: '127.0.0.1' }), options), true)
  assert.strictEqual(authorizeWebSocketUpgrade(request('http://127.0.0.1', proto, { host: 'rebind.example', remoteAddress: '127.0.0.1' }), options), false)
  assert.strictEqual(authorizeWebSocketUpgrade(request('http://192.168.1.5', '0x0-v1, 0x0-session.lan', { host: '192.168.1.5', remoteAddress: '192.168.1.9' }), options), true)
  // On any other port the address alone is still not this server.
  assert.strictEqual(allowedHost('127.0.0.1', { ...options, port: 3000 }), null)
  assert.strictEqual(isAllowedWebSocketOrigin('http://127.0.0.1', { ...options, port: 3000 }), false)
  assert.strictEqual(allowedHost('127.0.0.1', { ...options, port: 8080 }), null)
})

await test('--lan: another device has a session of its own, which opens nothing on this machine', () => {
  const options = { sessionToken: 'local', lanToken: 'lan', port: 3000, lanIps: ['192.168.1.5'] }
  const lan = 'http://192.168.1.5:3000'
  const local = 'http://127.0.0.1:3000'
  const proto = token => `0x0-v1, 0x0-session.${token}`
  assert.strictEqual(authorizeWebSocketUpgrade(request(lan, proto('lan'), { host: '192.168.1.5:3000', remoteAddress: '192.168.1.9' }), options), true)
  assert.strictEqual(authorizeWebSocketUpgrade(request(lan, proto('local'), { host: '192.168.1.5:3000', remoteAddress: '192.168.1.9' }), options), false, 'this machine\'s session from the network')
  assert.strictEqual(authorizeWebSocketUpgrade(request(local, proto('lan'), { host: '127.0.0.1:3000', remoteAddress: '127.0.0.1' }), options), false, 'the network session on 127.0.0.1')
  assert.strictEqual(authorizeWebSocketUpgrade(request(local, proto('local'), { host: '127.0.0.1:3000', remoteAddress: '192.168.1.9' }), options), false, 'a 127.0.0.1 origin that came over the network')
  assert.strictEqual(authorizeWebSocketUpgrade(request(local, proto('local'), { host: '192.168.1.5:3000', remoteAddress: '127.0.0.1' }), options), false, 'origin and host disagree')
  assert.strictEqual(authorizeWebSocketUpgrade(request(local, proto('local'), { host: '127.0.0.1:3000', remoteAddress: '::ffff:127.0.0.1' }), options), true)
  // Before any device traded a code there is no network session at all: an empty token opens nothing.
  const none = { ...options, lanToken: null }
  assert.strictEqual(authorizeWebSocketUpgrade(request(lan, proto(''), { host: '192.168.1.5:3000' }), none), false)
  assert.strictEqual(authorizeWebSocketUpgrade(request(lan, proto('null'), { host: '192.168.1.5:3000' }), none), false)
  // An address that is not one of this machine's local network addresses.
  assert.strictEqual(authorizeWebSocketUpgrade(request('http://192.168.1.6:3000', proto('lan')), options), false)
  // One session per device: any of them, and nothing else.
  const several = { sessionToken: 'local', lanTokens: ['phone', 'tablet'], port: 3000, lanIps: ['192.168.1.5'] }
  for (const token of ['phone', 'tablet']) {
    assert.strictEqual(authorizeWebSocketUpgrade(request(lan, proto(token), { host: '192.168.1.5:3000', remoteAddress: '192.168.1.9' }), several), true)
  }
  assert.strictEqual(authorizeWebSocketUpgrade(request(lan, proto('local'), { host: '192.168.1.5:3000' }), several), false)
  assert.strictEqual(authorizeWebSocketUpgrade(request(lan, proto('phon'), { host: '192.168.1.5:3000' }), several), false)
  assert.strictEqual(authorizeWebSocketUpgrade(request(lan, proto('phone'), { host: '192.168.1.5:3000' }), { ...several, lanTokens: [] }), false)
})

await test('--lan: each device has its own 8 hours, from when it opened its link', () => {
  let t = 0
  const ended = []
  const hour = 60 * 60_000
  const sessions = createLanSessions({ now: () => t, onEnd: token => ended.push(token) })
  assert.deepStrictEqual(sessions.tokens(), [])
  const morning = sessions.issue()
  t = 7 * hour
  const late = sessions.issue()
  assert.notStrictEqual(morning, late)
  assert.deepStrictEqual(sessions.tokens(), [morning, late])
  t = 8 * hour
  assert.deepStrictEqual(sessions.tokens(), [late], 'the first one ends at its eighth hour')
  assert.deepStrictEqual(ended, [morning])
  t = 15 * hour - 1
  assert.deepStrictEqual(sessions.tokens(), [late], 'the one let in at hour 7 is still in at hour 15')
  t = 15 * hour
  assert.deepStrictEqual(sessions.tokens(), [])
  assert.deepStrictEqual(ended, [morning, late])

  // Past the limit the oldest gives way, and its pages are closed.
  const few = createLanSessions({ now: () => t, max: 2, onEnd: token => ended.push(token) })
  const [a, b, c] = [few.issue(), few.issue(), few.issue()]
  assert.deepStrictEqual(few.tokens(), [b, c])
  assert.strictEqual(ended.at(-1), a)
})

await test('--lan serves home and office addresses and the 100.64/10 range (Tailscale, carrier NAT), never public ones', () => {
  const ips = getLanIps({
    lo0: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
    en0: [{ family: 'IPv4', internal: false, address: '192.168.1.5' }, { family: 'IPv6', internal: false, address: 'fe80::1' }],
    en1: [{ family: 'IPv4', internal: false, address: '10.0.0.7' }, { family: 'IPv4', internal: false, address: '172.20.1.2' }],
    wan: [{ family: 'IPv4', internal: false, address: '203.0.113.9' }, { family: 'IPv4', internal: false, address: '172.32.0.1' }],
    tailscale: [{ family: 'IPv4', internal: false, address: '100.101.102.103' }, { family: 'IPv6', internal: false, address: 'fd7a:115c:a1e0::1' }],
    edges: [{ family: 'IPv4', internal: false, address: '100.64.0.1' }, { family: 'IPv4', internal: false, address: '100.127.255.254' }],
    // Just outside 100.64.0.0/10, and other public addresses that only look alike.
    outside: ['100.63.255.255', '100.128.0.1', '100.1.2.3', '100.200.1.1', '101.64.0.1', '1100.64.0.1', '11.0.0.1', '192.169.0.1']
      .map(address => ({ family: 'IPv4', internal: false, address }))
  })
  assert.deepStrictEqual(ips, ['192.168.1.5', '10.0.0.7', '172.20.1.2', '100.101.102.103', '100.64.0.1', '100.127.255.254'])
})

await test('link codes — work once, for their time, and tell when a guarded one comes twice', () => {
  let t = 1_000
  const reused = []
  const codes = createLinkCodes({ now: () => t, onReuse: scope => reused.push(scope) })
  const lan = codes.issue({ scope: 'lan', ttlMs: 1000 })
  assert.match(lan, /^[A-Za-z0-9_-]{43}$/)
  assert.strictEqual(new URL(withWebCode('http://192.168.1.5:3000', lan)).hash, `#code=${lan}`)
  assert.strictEqual(codes.redeem('nope'), null)
  assert.strictEqual(codes.redeem(undefined), null)
  assert.strictEqual(codes.redeem({}), null)
  assert.strictEqual(codes.redeem(lan), 'lan')
  assert.strictEqual(codes.redeem(lan), null, 'once')
  assert.deepStrictEqual(reused, [], 'an unguarded code used twice is only refused')
  const late = codes.issue({ scope: 'lan', ttlMs: 1000 })
  t += 1000
  assert.strictEqual(codes.redeem(late), null, 'too late')
  const guarded = codes.issue({ scope: 'local', ttlMs: 1000, guard: true })
  assert.strictEqual(codes.redeem(guarded), 'local')
  assert.strictEqual(codes.redeem(guarded), null)
  assert.deepStrictEqual(reused, ['local'])
  // Codes nobody used do not pile up.
  const first = codes.issue({ ttlMs: 60_000 })
  for (let i = 0; i < 200; i++) codes.issue({ ttlMs: 60_000 })
  assert.strictEqual(codes.redeem(first), null)
})

identityStore.save({ number: '0x0-123-4567-8901', createdAt: Date.now() })
const sessionToken = createWebSessionToken()
const reusedLinks = []
const web = await startWebServer(0, { sessionToken, onLinkReused: scope => reusedLinks.push(scope) })
const { port, close } = web
const wsUrl = `ws://127.0.0.1:${port}`
const origin = `http://127.0.0.1:${port}`
const host = `127.0.0.1:${port}`
const trade = code => fetchRaw(port, { method: 'POST', path: '/session', headers: { host, origin, 'content-type': 'application/json' }, body: JSON.stringify({ code }) })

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
    assert.match(message.data.version, /^\d+\.\d+\.\d+/, 'the page is told the version it runs on')
  })

  await test('live WebSocket — a "localhost" page, or another Host, is rejected', async () => {
    const protocols = ['0x0-v1', `0x0-session.${sessionToken}`]
    assert.strictEqual(await rejectedConnection(wsUrl, { origin: `http://localhost:${port}`, protocols }), 403)
    assert.strictEqual(await new Promise((resolve) => {
      const ws = new WebSocket(wsUrl, protocols, { origin, headers: { host: `rebind.example:${port}` } })
      ws.once('unexpected-response', (_req, res) => { res.resume(); resolve(res.statusCode) })
      ws.once('open', () => { ws.close(); resolve('opened') })
      ws.once('error', () => {})
    }), 403)
  })

  await test('pages — only for this address, with headers that keep everything else out', async () => {
    const page = await fetchRaw(port, { headers: { host } })
    assert.ok(page.status === 200 || page.status === 404, `status ${page.status}`) // 404 where the page is not built
    const csp = page.headers['content-security-policy']
    for (const part of ["default-src 'self'", "script-src 'self'", "font-src 'self'", `connect-src 'self' ws://${host}`, "object-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'"]) {
      assert.ok(csp.includes(part), `CSP lacks ${part}: ${csp}`)
    }
    assert.doesNotMatch(csp, /https?:\/\/(?!127\.0\.0\.1)/, 'nothing from outside is allowed')
    assert.strictEqual(page.headers['x-content-type-options'], 'nosniff')
    assert.strictEqual(page.headers['x-frame-options'], 'DENY')
    assert.strictEqual(page.headers['referrer-policy'], 'no-referrer')
    assert.strictEqual(page.headers['cache-control'], 'no-store')
    assert.strictEqual(page.headers['cross-origin-resource-policy'], 'same-origin')
    assert.strictEqual(page.headers['x-powered-by'], undefined)
    assert.strictEqual((await fetchRaw(port, { path: '/nothing-here', headers: { host } })).headers['x-frame-options'], 'DENY', 'also on what is not found')

    // A name pointed at this machine by a page elsewhere, and "localhost" (sent on, without anything secret).
    assert.strictEqual((await fetchRaw(port, { headers: { host: `rebind.example:${port}` } })).status, 403)
    assert.strictEqual((await fetchRaw(port, { headers: { host: `[::1]:${port}` } })).status, 403)
    const old = await fetchRaw(port, { headers: { host: `localhost:${port}` } })
    assert.strictEqual(old.status, 308)
    assert.strictEqual(old.headers.location, `http://127.0.0.1:${port}/`)
    assert.strictEqual((await fetchRaw(port, { method: 'POST', path: '/session', headers: { host: `localhost:${port}`, 'content-type': 'application/json' }, body: '{}' })).status, 403)
  })

  await test('the built page loads nothing from outside', () => {
    const dist = new URL('../dist/web/', import.meta.url)
    const source = fs.readFileSync(new URL('../web-ui/index.html', import.meta.url), 'utf8') +
      fs.readFileSync(new URL('../web-ui/src/styles/main.css', import.meta.url), 'utf8')
    assert.doesNotMatch(source, /fonts\.googleapis|fonts\.gstatic|<link[^>]+href="https?:|url\(\s*['"]?https?:|@import/)
    if (!fs.existsSync(new URL('index.html', dist))) return // not built here: the sources above are what is built
    const html = fs.readFileSync(new URL('index.html', dist), 'utf8')
    assert.doesNotMatch(html, /(src|href)="(https?:)?\/\//, 'an address outside this server')
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/, 'a script written into the page')
    for (const file of fs.readdirSync(new URL('assets/', dist)).filter(name => name.endsWith('.css'))) {
      assert.doesNotMatch(fs.readFileSync(new URL(`assets/${file}`, dist), 'utf8'), /url\(\s*['"]?https?:|@import/)
    }
  })

  await test('the link the browser is opened with holds a code that works once, not the session', async () => {
    const link = new URL(web.openLink())
    assert.strictEqual(link.origin, origin)
    assert.strictEqual(link.search, '')
    const code = new URLSearchParams(link.hash.slice(1)).get('code')
    assert.ok(code && !link.href.includes(sessionToken))
    assert.strictEqual(web.localLink(), withWebSession(origin, sessionToken))

    // Not from another origin, not without one, not as a form, not with a wrong code.
    const post = headers => fetchRaw(port, { method: 'POST', path: '/session', headers: { host, ...headers }, body: JSON.stringify({ code }) })
    assert.strictEqual((await post({ origin: 'http://evil.example', 'content-type': 'application/json' })).status, 403)
    assert.strictEqual((await post({ 'content-type': 'application/json' })).status, 403)
    assert.strictEqual((await post({ origin, 'content-type': 'text/plain' })).status, 404)
    assert.strictEqual((await trade('x'.repeat(43))).status, 404)
    assert.strictEqual((await fetchRaw(port, { method: 'POST', path: '/session', headers: { host, origin, 'content-type': 'application/json' }, body: 'x'.repeat(5000) })).status, 413)

    const first = await trade(code)
    assert.strictEqual(first.status, 200)
    assert.strictEqual(first.headers['cache-control'], 'no-store')
    assert.deepStrictEqual(JSON.parse(first.body), { token: sessionToken })
    assert.deepStrictEqual(reusedLinks, [])
  })

  await test('that link opened a second time: the open page is closed and the session replaced', async () => {
    const code = new URLSearchParams(new URL(web.openLink()).hash.slice(1)).get('code')
    assert.strictEqual((await trade(code)).status, 200)
    const tab = new WebSocket(wsUrl, ['0x0-v1', `0x0-session.${sessionToken}`], { origin })
    await new Promise((resolve, reject) => { tab.once('message', resolve); tab.once('error', reject) })
    const closed = new Promise(resolve => tab.once('close', code => resolve(code)))

    assert.strictEqual((await trade(code)).status, 404)
    assert.deepStrictEqual(reusedLinks, ['local'])
    assert.strictEqual(await closed, 4000)
    assert.notStrictEqual(web.sessionToken, sessionToken)
    assert.strictEqual(await rejectedConnection(wsUrl, { origin, protocols: ['0x0-v1', `0x0-session.${sessionToken}`] }), 403)
    const again = await acceptedConnection(wsUrl, { origin, protocols: ['0x0-v1', `0x0-session.${web.sessionToken}`] })
    assert.strictEqual(again.event, 'init')
    assert.ok(web.localLink().endsWith(`#session=${web.sessionToken}`))
  })

  await test('without --lan there is no link and no session for another device', async () => {
    assert.deepStrictEqual(web.lanLinks(), [])
    assert.strictEqual(web.lan, false)
    assert.strictEqual(web.server.address().address, '127.0.0.1')
  })
} finally {
  await close()
}

// With a home or office network on this machine: the real listeners. Without one (a sandbox, CI)
// there is nothing to listen on, and the rules are covered by the tests above.
const lanIp = getLanIps()[0]
if (!lanIp) {
  console.log('  - --lan with real addresses: skipped, this machine has no home or office network address')
} else {
  let t = Date.now()
  const lanWeb = await startWebServer(0, { lan: true, now: () => t })
  const lanPort = lanWeb.port
  const lanOrigin = `http://${lanIp}:${lanPort}`
  const lanRequest = (options) => new Promise((resolve, reject) => {
    const req = http.request({ host: lanIp, port: lanPort, agent: false, ...options, headers: { host: `${lanIp}:${lanPort}`, ...options.headers } }, (res) => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }))
    })
    req.on('error', reject)
    req.end(options.body)
  })
  const tradeLan = code => lanRequest({ method: 'POST', path: '/session', headers: { origin: lanOrigin, 'content-type': 'application/json' }, body: JSON.stringify({ code }) })
  try {
    await test('--lan listens on each address by itself, never on every interface', async () => {
      assert.strictEqual(lanWeb.server.address().address, '127.0.0.1')
      assert.ok(lanWeb.lanIps.includes(lanIp))
      const links = lanWeb.lanLinks()
      assert.strictEqual(links.length, lanWeb.lanIps.length)
      for (const link of links) assert.match(link, /^http:\/\/(10|172|192|100)\.[\d.]+:\d+\/#code=[\w-]{43}$/)
    })

    await test('--lan: a link works once and gives a session of its own, which ends after 8 hours', async () => {
      const code = new URLSearchParams(new URL(lanWeb.lanLinks().find(link => link.includes(`//${lanIp}:`))).hash.slice(1)).get('code')
      const first = await tradeLan(code)
      assert.strictEqual(first.status, 200)
      const { token } = JSON.parse(first.body)
      assert.match(token, /^[\w-]{43}$/)
      assert.notStrictEqual(token, lanWeb.sessionToken)
      assert.strictEqual((await tradeLan(code)).status, 404, 'once')

      const lanWs = `ws://${lanIp}:${lanPort}`
      const init = await acceptedConnection(lanWs, { origin: lanOrigin, protocols: ['0x0-v1', `0x0-session.${token}`] })
      assert.strictEqual(init.event, 'init')
      // This machine's session is not taken from the network, nor the network's on this machine.
      assert.strictEqual(await rejectedConnection(lanWs, { origin: lanOrigin, protocols: ['0x0-v1', `0x0-session.${lanWeb.sessionToken}`] }), 403)
      assert.strictEqual(await rejectedConnection(`ws://127.0.0.1:${lanPort}`, { origin: `http://127.0.0.1:${lanPort}`, protocols: ['0x0-v1', `0x0-session.${token}`] }), 403)
      // A code printed for another device is not traded on this machine's address, nor this machine's on the network.
      const lanCode = new URLSearchParams(new URL(lanWeb.lanLinks()[0]).hash.slice(1)).get('code')
      const onLocal = await fetchRaw(lanPort, { method: 'POST', path: '/session', headers: { host: `127.0.0.1:${lanPort}`, origin: `http://127.0.0.1:${lanPort}`, 'content-type': 'application/json' }, body: JSON.stringify({ code: lanCode }) })
      assert.strictEqual(onLocal.status, 404)
      const localCode = new URLSearchParams(new URL(lanWeb.openLink()).hash.slice(1)).get('code')
      assert.strictEqual((await tradeLan(localCode)).status, 404)

      const open = new WebSocket(lanWs, ['0x0-v1', `0x0-session.${token}`], { origin: lanOrigin })
      await new Promise((resolve, reject) => { open.once('message', resolve); open.once('error', reject) })
      const closed = new Promise(resolve => open.once('close', resolve))
      t += 8 * 60 * 60_000 + 1
      assert.strictEqual(await rejectedConnection(lanWs, { origin: lanOrigin, protocols: ['0x0-v1', `0x0-session.${token}`] }), 403, 'after 8 hours')
      await closed
    })

    await test('--lan: a device let in at hour 7 keeps its own 8 hours when the first one is put out', async () => {
      const hour = 60 * 60_000
      const lanWs = `ws://${lanIp}:${lanPort}`
      const enter = async () => {
        const code = new URLSearchParams(new URL(lanWeb.lanLinks().find(link => link.includes(`//${lanIp}:`))).hash.slice(1)).get('code')
        const { token } = JSON.parse((await tradeLan(code)).body)
        const ws = new WebSocket(lanWs, ['0x0-v1', `0x0-session.${token}`], { origin: lanOrigin })
        await new Promise((resolve, reject) => { ws.once('message', resolve); ws.once('error', reject) })
        const state = { token, ws, closed: null }
        ws.once('close', code => { state.closed = code })
        return state
      }
      const first = await enter()
      t += 7 * hour
      const second = await enter()
      assert.notStrictEqual(first.token, second.token, 'a session of its own')
      t += hour + 1 // hour 8 for the first, hour 1 for the second
      assert.strictEqual(await rejectedConnection(lanWs, { origin: lanOrigin, protocols: ['0x0-v1', `0x0-session.${first.token}`] }), 403)
      for (let i = 0; i < 100 && first.closed === null; i++) await new Promise(resolve => setTimeout(resolve, 20))
      assert.strictEqual(first.closed, 4000, 'the first device is out')
      assert.strictEqual(second.closed, null, 'the second stays open')
      assert.strictEqual((await acceptedConnection(lanWs, { origin: lanOrigin, protocols: ['0x0-v1', `0x0-session.${second.token}`] })).event, 'init')
      t += 7 * hour // hour 8 for the second
      assert.strictEqual(await rejectedConnection(lanWs, { origin: lanOrigin, protocols: ['0x0-v1', `0x0-session.${second.token}`] }), 403)
      for (let i = 0; i < 100 && second.closed === null; i++) await new Promise(resolve => setTimeout(resolve, 20))
      assert.strictEqual(second.closed, 4000)
    })
  } finally {
    await lanWeb.close()
  }
}

// --port 80, where this machine lets a program without special rights listen there (and the port is free).
{
  const web80 = await startWebServer(80, { lan: false }).catch(() => null)
  if (!web80 || web80.port !== 80) {
    console.log('  - --port 80 with a real listener: skipped, port 80 cannot be used here')
    await web80?.close()
  } else {
    try {
      await test('--port 80: the page, the session and the connection work without a port in Host and Origin', async () => {
        const origin = 'http://127.0.0.1'
        assert.strictEqual(new URL(web80.localLink()).origin, origin)
        assert.ok(!web80.localLink().includes(':80/'), web80.localLink())
        const page = await fetchRaw(80, { headers: { host: '127.0.0.1' } })
        assert.ok(page.status === 200 || page.status === 404, `status ${page.status}`)
        assert.ok(page.headers['content-security-policy'].includes("connect-src 'self' ws://127.0.0.1;"), page.headers['content-security-policy'])
        assert.ok([200, 404].includes((await fetchRaw(80, { headers: { host: '127.0.0.1:80' } })).status))
        assert.strictEqual((await fetchRaw(80, { headers: { host: 'rebind.example' } })).status, 403)
        const old = await fetchRaw(80, { headers: { host: 'localhost' } })
        assert.strictEqual(old.status, 308)
        assert.strictEqual(old.headers.location, 'http://127.0.0.1/')
        const code = new URLSearchParams(new URL(web80.openLink()).hash.slice(1)).get('code')
        const traded = await fetchRaw(80, { method: 'POST', path: '/session', headers: { host: '127.0.0.1', origin, 'content-type': 'application/json' }, body: JSON.stringify({ code }) })
        assert.strictEqual(traded.status, 200)
        // ws leaves the default port out of Host too, as a browser does.
        const init = await acceptedConnection('ws://127.0.0.1', { origin, protocols: ['0x0-v1', `0x0-session.${JSON.parse(traded.body).token}`] })
        assert.strictEqual(init.event, 'init')
      })
    } finally {
      await web80.close()
    }
  }
}

// The command itself, without a terminal (as under launchd, systemd or nohup).
if (process.platform !== 'win32') {
  const CLI = fileURLToPath(new URL('../bin/c0x0.js', import.meta.url))
  // No network: the bootstrap address is this machine, and nothing listens there.
  const env = { ...process.env, ZX0_TEST_BOOTSTRAP: '127.0.0.1:1', ZX0_PUBLIC_RELAYS: '', ZX0_RELAY: '', ZX0_PUSH: 'off', FORCE_COLOR: '0' }
  delete env.ZX0_HOME
  const run = (...args) => {
    const child = spawn(process.execPath, [CLI, 'web', '--no-open', '--port', '0', ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    const state = { child, out: '', exit: null }
    child.stdout.on('data', d => { state.out += d })
    child.stderr.on('data', d => { state.out += d })
    child.once('exit', (code, signal) => { state.exit = { code, signal } })
    state.until = async (check, ms = 15_000) => {
      for (const end = Date.now() + ms; Date.now() < end && !check() && state.exit === null;) await new Promise(resolve => setTimeout(resolve, 50))
      return check()
    }
    state.stop = async () => {
      child.kill('SIGTERM')
      await state.until(() => state.exit !== null, 10_000)
      if (state.exit === null) child.kill('SIGKILL')
    }
    return state
  }
  const codesIn = out => [...out.matchAll(/#code=([\w-]{43})/g)].map(m => m[1])

  await test('c0x0 web --lan without a terminal: SIGUSR1 prints new one-time links', async () => {
    const web = run('--lan')
    try {
      assert.ok(await web.until(() => /ctrl\+c to stop/.test(web.out)), web.out)
      if (lanIp) {
        assert.match(web.out, new RegExp(`// for new links: kill -USR1 ${web.child.pid}\\. ctrl\\+c to stop`))
        const first = codesIn(web.out)
        assert.ok(first.length > 0, web.out)
        web.child.kill('SIGUSR1')
        assert.ok(await web.until(() => codesIn(web.out).length >= first.length * 2), web.out)
        assert.match(web.out, /\/\/ new links\. each works once, for 10 minutes/)
        const all = codesIn(web.out)
        assert.strictEqual(new Set(all).size, all.length, 'every link has a code of its own')
        // The new link lets a device in.
        const link = new URL(web.out.match(/http:\/\/\S+#code=[\w-]{43}/g).filter(l => l.includes(`//${lanIp}:`)).at(-1))
        const traded = await new Promise((resolve, reject) => {
          const req = http.request({ host: link.hostname, port: link.port, method: 'POST', path: '/session', agent: false, headers: { host: link.host, origin: link.origin, 'content-type': 'application/json' } }, res => { res.resume(); resolve(res.statusCode) })
          req.on('error', reject)
          req.end(JSON.stringify({ code: new URLSearchParams(link.hash.slice(1)).get('code') }))
        })
        assert.strictEqual(traded, 200)
      } else {
        // No such network here: the signal prints nothing, and does not end the command.
        web.child.kill('SIGUSR1')
        await new Promise(resolve => setTimeout(resolve, 500))
        assert.deepStrictEqual(codesIn(web.out), [])
      }
      assert.strictEqual(web.exit, null, 'still running')
      assert.doesNotMatch(web.out, /Debugger listening/)
    } finally {
      await web.stop()
    }
    assert.deepStrictEqual(web.exit, { code: 0, signal: null }, web.out)
  })

  await test('c0x0 web without --lan: SIGUSR1 prints nothing and the page stays up', async () => {
    const web = run()
    try {
      assert.ok(await web.until(() => /ctrl\+c to stop/.test(web.out)), web.out)
      assert.doesNotMatch(web.out, /USR1/)
      const before = web.out
      web.child.kill('SIGUSR1')
      await new Promise(resolve => setTimeout(resolve, 500))
      assert.strictEqual(web.out, before)
      assert.strictEqual(web.exit, null, 'still running')
    } finally {
      await web.stop()
    }
    assert.deepStrictEqual(web.exit, { code: 0, signal: null }, web.out)
  })
}
fs.rmSync(tmpHome, { recursive: true, force: true })

console.log(`\nWeb security: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
