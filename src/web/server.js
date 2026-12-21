import http from 'http'
import { EventEmitter } from 'events'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { randomBytes, timingSafeEqual } from 'crypto'
import { fileURLToPath } from 'url'
import { createRequire } from 'node:module'
import express from 'express'
import { WebSocketServer } from 'ws'
import { createApiHandler } from './api.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DIST = path.resolve(__dirname, '../../dist/web')
const { version } = createRequire(import.meta.url)('../../package.json')
const SESSION_PROTOCOL_PREFIX = '0x0-session.'
// The page is served on this address only. Not "localhost": that can also mean ::1, where another
// program of this machine may be listening, and it would be handed the link.
const LOOPBACK = '127.0.0.1'

// A link with a one-time code: the page trades the code for its session (POST /session).
export const OPEN_CODE_TTL_MS = 60_000             // the link handed to the program that opens the browser
export const LINK_CODE_TTL_MS = 10 * 60_000        // a link printed for another device (--lan)
export const LAN_SESSION_TTL_MS = 8 * 60 * 60_000  // how long another device stays in, from its own link
const MAX_CODES = 64
const MAX_LAN_SESSIONS = 64                       // devices in at one time; the oldest gives way

export function createWebSessionToken(randomBytesImpl = randomBytes) {
  return randomBytesImpl(32).toString('base64url')
}

export function withWebSession(baseUrl, sessionToken) {
  return `${baseUrl.replace(/\/$/, '')}/#session=${encodeURIComponent(sessionToken)}`
}

// The code stays in the fragment, which a browser sends nowhere.
export function withWebCode(baseUrl, code) {
  return `${baseUrl.replace(/\/$/, '')}/#code=${encodeURIComponent(code)}`
}

// False when running from a source tree where the UI was not built (npm run build:web).
export function webUiBuilt() {
  return fs.existsSync(path.join(DIST, 'index.html'))
}

function sessionProtocol(request) {
  const header = request.headers['sec-websocket-protocol']
  if (typeof header !== 'string') return null
  return header
    .split(',')
    .map(value => value.trim())
    .find(value => value.startsWith(SESSION_PROTOCOL_PREFIX)) ?? null
}

function sameToken(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string' || !expected) return false
  const actualBytes = Buffer.from(actual)
  const expectedBytes = Buffer.from(expected)
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes)
}

// The host of an allowed page origin (`http://<address>:<port>` and nothing else), or null: this
// machine's own address, or with --lan one of its addresses on the local network.
function originHost(origin, { port, lanIps = [] }) {
  if (typeof origin !== 'string') return null
  let parsed
  try {
    parsed = new URL(origin)
  } catch {
    return null
  }

  if (parsed.protocol !== 'http:' || parsed.username || parsed.password ||
      parsed.pathname !== '/' || parsed.search || parsed.hash) return null
  const originPort = parsed.port || '80'
  if (originPort !== String(port)) return null

  return parsed.hostname === LOOPBACK || lanIps.includes(parsed.hostname) ? parsed.hostname : null
}

export function isAllowedWebSocketOrigin(origin, options) {
  return originHost(origin, options) !== null
}

// The same for the Host header of a request: exactly `<address>:<port>`, or the address alone on
// port 80, where browsers leave the port out. Any other name (one that a page elsewhere made
// point at this machine, "localhost") gets nothing.
export function allowedHost(host, { port, lanIps = [] }) {
  if (typeof host !== 'string') return null
  return [LOOPBACK, ...lanIps].find(ip => host === `${ip}:${port}` || (Number(port) === 80 && host === ip)) ?? null
}

// An address as it is written in a link or a header: without the port on 80, as browsers show it.
const authority = (ip, port) => Number(port) === 80 ? ip : `${ip}:${port}`

const isLoopbackAddress = address => address === LOOPBACK || address === `::ffff:${LOOPBACK}`

// The page on this machine uses `sessionToken`, and only from this machine. A page opened on
// another device (--lan) uses a session of its own (`lanToken`, or one of `lanTokens`: one per
// device), which ends by itself and opens nothing on 127.0.0.1; without one no other device gets in.
export function authorizeWebSocketUpgrade(request, options) {
  const { sessionToken, lanToken = null, lanTokens = [], port, lanIps = [] } = options
  const host = originHost(request.headers.origin, { port, lanIps })
  if (!host) return false
  if (request.headers.host !== undefined && allowedHost(request.headers.host, { port, lanIps }) !== host) return false
  const protocol = sessionProtocol(request)
  if (!protocol) return false
  const token = protocol.slice(SESSION_PROTOCOL_PREFIX.length)
  if (host !== LOOPBACK) return [lanToken, ...lanTokens].filter(known => sameToken(token, known)).length > 0
  const remote = request.socket?.remoteAddress
  if (remote !== undefined && !isLoopbackAddress(remote)) return false
  return sameToken(token, sessionToken)
}

// One-time codes for links. `guard`: the code passed through a place others on this machine can
// read (the command line of the program that opens the browser). If it comes a second time,
// someone else may have used it first: `onReuse` runs, so what it opened can be ended.
export function createLinkCodes({ now = Date.now, randomBytesImpl = randomBytes, onReuse = () => {} } = {}) {
  const codes = new Map() // code → { scope, expiresAt, guard, used }

  function sweep() {
    const t = now()
    for (const [code, entry] of codes) if (entry.expiresAt <= t) codes.delete(code)
    while (codes.size > MAX_CODES) codes.delete(codes.keys().next().value)
  }

  return {
    issue({ scope = 'local', ttlMs = LINK_CODE_TTL_MS, guard = false } = {}) {
      const code = createWebSessionToken(randomBytesImpl)
      codes.set(code, { scope, expiresAt: now() + ttlMs, guard, used: false })
      sweep()
      return code
    },
    // The scope the code was made for ('local' or 'lan'), or null. Works once.
    redeem(code) {
      sweep()
      if (typeof code !== 'string' || code.length > 128) return null
      let found = null
      for (const [known, entry] of codes) if (sameToken(code, known)) found = entry
      if (!found) return null
      if (found.used) {
        if (found.guard) onReuse(found.scope)
        return null
      }
      found.used = true
      if (!found.guard) codes.delete(code)
      return found.scope
    }
  }
}

// The sessions of other devices (--lan): one per device, each for `ttlMs` from the moment that
// device traded its code, so one let in late is not cut off with the ones before it. `onEnd(token)`
// runs when one ends (its time is up, or it gave way to a newer one past `max`).
export function createLanSessions({ now = Date.now, ttlMs = LAN_SESSION_TTL_MS, max = MAX_LAN_SESSIONS, onEnd = () => {}, randomBytesImpl = randomBytes } = {}) {
  const sessions = new Map() // token → when it ends

  function end(token) {
    sessions.delete(token)
    onEnd(token)
  }
  // The sessions still good, after ending the ones whose time is up.
  function tokens() {
    const t = now()
    for (const [token, expiresAt] of sessions) if (expiresAt <= t) end(token)
    return [...sessions.keys()]
  }

  return {
    tokens,
    issue() {
      tokens()
      const token = createWebSessionToken(randomBytesImpl)
      sessions.set(token, now() + ttlMs)
      while (sessions.size > max) end(sessions.keys().next().value)
      return token
    },
    clear() { sessions.clear() }
  }
}

// Sent with every answer: the page loads and connects to nothing but this server, is never shown
// inside another page, and nothing it shows is kept by the browser.
export function securityHeaders(host) {
  return {
    'Content-Security-Policy': [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data:",
      "font-src 'self'",
      `connect-src 'self' ws://${host}`,
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'"
    ].join('; '),
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Cache-Control': 'no-store'
  }
}

function rejectUpgrade(socket) {
  socket.end(
    'HTTP/1.1 403 Forbidden\r\n' +
    'Connection: close\r\n' +
    'Content-Length: 0\r\n' +
    '\r\n'
  )
}

// How the server tells open tabs that it stopped: they stop reconnecting (a restart has a new link).
export const STOPPED_CLOSE_CODE = 4000
// How many ports past a busy one are tried.
const PORT_TRIES = 100

// One engine (api.js) for the whole server, however many tabs or browsers are open: one connection
// per PIN and contact and one outbox, so what any tab sends goes out, in order, and every tab sees
// what arrives. Its events go to every tab; answers to a request (a list, a chat opened) only to the
// tab that asked. The latest connection state is kept, for tabs that open later.
function createEngineHub({ onError = () => {} } = {}) {
  const sockets = new Set()
  const statuses = new Map()   // 'pin:<id>' or 'contact:<id>' → the latest peer.status event
  const requesters = new Map() // '<pinId>:<pubKeyHex>' → lobby.connected event

  const channel = new EventEmitter()
  channel.OPEN = 1
  channel.readyState = 0 // open after the engine is made, so it sends no snapshot of its own
  channel.send = (raw) => {
    remember(raw)
    for (const ws of sockets) if (ws.readyState === ws.OPEN) ws.send(raw)
  }

  function remember(raw) {
    if (!/^\{"event":"(peer\.status|lobby\.(dis)?connected|contact\.removed|pin\.revoked)"/.test(raw)) return
    const event = JSON.parse(raw)
    if (event.event === 'peer.status') statuses.set(event.contactId ? `contact:${event.contactId}` : `pin:${event.pinId}`, raw)
    else if (event.event === 'contact.removed') statuses.delete(`contact:${event.contactId}`)
    else if (event.event === 'pin.revoked') statuses.delete(`pin:${event.pinId}`)
    else if (event.event === 'lobby.connected') requesters.set(`${event.pinId}:${event.pubKeyHex}`, raw)
    else requesters.delete(`${event.pinId}:${event.pubKeyHex}`)
  }

  const engine = createApiHandler(channel)
  channel.readyState = channel.OPEN

  function add(ws) {
    sockets.add(ws)
    ws.on('close', () => sockets.delete(ws))
    // A frame past maxPayload or a malformed one is an 'error' on that socket: without a listener
    // it would end the process and every other tab with it. Only this tab is closed.
    ws.on('error', () => ws.terminate())
    const reply = (event, payload = {}) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ event, ...payload }))
    }
    const initial = engine.initData()
    // With the version of this 0x0: the page shows the command an agent is set up with (main.ts).
    if (initial) reply('init', { data: { ...initial, version } })
    for (const raw of [...statuses.values(), ...requesters.values()]) ws.send(raw)

    ws.on('message', (raw) => {
      let msg
      try { msg = JSON.parse(raw.toString()) } catch { return }
      Promise.resolve()
        .then(() => engine.dispatch(msg, { reply }))
        .catch(err => onError(msg, err))
    })
  }

  return { engine, add, sockets }
}

// Listen on `port`, or on the next free one after it. Resolves with the port, or rejects.
async function listenOnFreePort(server, port, host) {
  for (let tryPort = port; ; tryPort++) {
    try {
      await new Promise((resolve, reject) => {
        const onError = (err) => { server.off('listening', onListening); reject(err) }
        const onListening = () => { server.off('error', onError); resolve() }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen(tryPort, host)
      })
      const address = server.address()
      return typeof address === 'object' && address ? address.port : tryPort
    } catch (err) {
      if (err.code !== 'EADDRINUSE' || port === 0 || tryPort >= 65535 || tryPort - port + 1 >= PORT_TRIES) throw err
    }
  }
}

// `lan`: also serve this machine's addresses on the local network (getLanIps), each on a listener
// of its own (never 0.0.0.0, which would include public addresses).
export async function startWebServer(
  port = 3000,
  { lan = false, sessionToken = createWebSessionToken(), onError, now = Date.now, onLinkReused = () => {} } = {}
) {
  let lanIps = lan ? getLanIps() : []
  let actualPort = port
  let localToken = sessionToken
  const scopes = new Map() // ws → { scope: 'local' | 'lan', token }

  const allowed = () => ({ port: actualPort, lanIps })
  // Closes the open pages of a scope, or only those of one session of it.
  function endSessions(scope, token = null) {
    for (const [ws, s] of scopes) {
      if (s.scope === scope && (token === null || s.token === token)) ws.close(STOPPED_CLOSE_CODE, 'stopped')
    }
  }
  const lanSessions = createLanSessions({ now, onEnd: token => endSessions('lan', token) })
  const currentLanTokens = lanSessions.tokens
  // The session a code gives. Another device gets one of its own, which ends by itself.
  const tokenFor = scope => scope === 'local' ? localToken : lanSessions.issue()
  const codes = createLinkCodes({
    now,
    onReuse(scope) {
      // The link was used twice: end what it opened, and go on with a new session.
      if (scope === 'local') localToken = createWebSessionToken()
      else lanSessions.clear()
      endSessions(scope)
      onLinkReused(scope)
    }
  })

  const app = express()
  app.disable('x-powered-by')

  app.use((req, res, next) => {
    const host = allowedHost(req.headers.host, allowed())
    if (!host) {
      // An old bookmark of "localhost": on to the address that can only be this program. The
      // answer holds no secret (the browser keeps the fragment to itself).
      if (req.headers.host === authority('localhost', actualPort) && req.method === 'GET') return res.redirect(308, `http://${authority(LOOPBACK, actualPort)}/`)
      return res.status(403).end()
    }
    res.set(securityHeaders(authority(host, actualPort)))
    req.webHost = host
    next()
  })

  // The page trades the code of its link for its session, once.
  app.post('/session', express.json({ limit: 1024 }), (req, res) => {
    if (originHost(req.headers.origin, allowed()) !== req.webHost) return res.status(403).end()
    const scope = codes.redeem(req.body?.code)
    // A code is for the kind of address it was printed with, and this machine's only from this machine.
    if (!scope || (scope === 'local') !== (req.webHost === LOOPBACK)) return res.status(404).end()
    if (scope === 'local' && !isLoopbackAddress(req.socket.remoteAddress)) return res.status(404).end()
    res.json({ token: tokenFor(scope) })
  })

  // ビルド済みフロントエンド配信。The UI has one page (its views live in the fragment), so a
  // path that is not a built file is a 404, not the page.
  app.use(express.static(DIST, { etag: false, lastModified: false, cacheControl: false }))
  app.use((_req, res) => res.status(404).type('text/plain').send('not found'))
  // A bad path (malformed, outside the folder) gets its status, without a stack trace in the terminal.
  app.use((err, _req, res, _next) => res.status(err.status || err.statusCode || 500).end())

  const server = http.createServer(app)

  // WebSocket はHTTP配信と分離して認証し、成功後にだけローカルデータを渡す。
  const wss = new WebSocketServer({
    noServer: true,
    // The page sends commands and messages of up to 65536 characters (at most 256 KB as UTF-8).
    maxPayload: 1024 * 1024,
    handleProtocols(protocols) {
      return protocols.has('0x0-v1') ? '0x0-v1' : false
    }
  })

  actualPort = await listenOnFreePort(server, port, LOOPBACK)
  server.on('error', () => {}) // after it listens, an error must not end the process

  function onUpgrade(request, socket, head) {
    socket.on('error', () => {})
    if (!authorizeWebSocketUpgrade(request, { sessionToken: localToken, lanTokens: currentLanTokens(), ...allowed() })) {
      rejectUpgrade(socket)
      return
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request)
    })
  }
  server.on('upgrade', onUpgrade)

  // The same page on each local network address, on the same port. An address that cannot be
  // used (gone meanwhile, the port taken there) is left out: this machine still works.
  const lanServers = []
  for (const ip of [...lanIps]) {
    const extra = http.createServer(app)
    try {
      await new Promise((resolve, reject) => {
        extra.once('error', reject)
        extra.listen(actualPort, ip, () => { extra.off('error', reject); resolve() })
      })
      extra.on('error', () => {})
      extra.on('upgrade', onUpgrade)
      lanServers.push(extra)
    } catch {
      lanIps = lanIps.filter(other => other !== ip)
    }
  }

  // The web UI is an inbox: it receives on every PIN, not only the one on screen.
  const hub = createEngineHub({ onError })
  void hub.engine.listenAll().catch(() => {})
  wss.on('connection', (ws, request) => {
    const scope = originHost(request?.headers.origin, allowed()) === LOOPBACK ? 'local' : 'lan'
    scopes.set(ws, { scope, token: sessionProtocol(request)?.slice(SESSION_PROTOCOL_PREFIX.length) ?? null })
    ws.on('close', () => scopes.delete(ws))
    hub.add(ws)
  })

  // Another device's session ends on time also while nothing asks for it.
  const expiry = setInterval(currentLanTokens, 60_000)
  expiry.unref?.()

  // Tabs are told the server stopped (so they stop reconnecting), then the connections and the server close.
  async function close() {
    clearInterval(expiry)
    for (const ws of wss.clients) ws.close(STOPPED_CLOSE_CODE, 'stopped')
    await hub.engine.shutdown().catch(() => {})
    await new Promise(resolve => wss.close(() => resolve()))
    for (const one of [server, ...lanServers]) {
      one.closeAllConnections?.()
      await new Promise(resolve => one.close(() => resolve()))
    }
  }

  return {
    server, wss, port: actualPort, lan: lanIps.length > 0, lanIps, engine: hub.engine, close,
    // The session of this machine's own page (a link used twice replaces it).
    get sessionToken() { return localToken },
    // The link printed for this machine: its fragment is the session itself, shown in this terminal only.
    localLink: () => withWebSession(`http://${authority(LOOPBACK, actualPort)}`, localToken),
    // The link handed to the program that opens the browser: a code that works once, for a minute.
    openLink: ({ ttlMs = OPEN_CODE_TTL_MS } = {}) =>
      withWebCode(`http://${authority(LOOPBACK, actualPort)}`, codes.issue({ scope: 'local', ttlMs, guard: true })),
    // One link per local network address, each with a code that works once.
    lanLinks: ({ ttlMs = LINK_CODE_TTL_MS } = {}) =>
      lanIps.map(ip => withWebCode(`http://${authority(ip, actualPort)}`, codes.issue({ scope: 'lan', ttlMs })))
  }
}

// 10/8, 172.16/12, 192.168/16, and 100.64/10: the range carriers share out, which is also where
// Tailscale and similar private networks between one's own devices put theirs.
const PRIVATE_IPV4_RE = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/

// This machine's addresses on a home or office network (10.x, 172.16–31.x, 192.168.x) and on a
// private network between its owner's devices (100.64–127.x). Public addresses are left out, and
// so is any other VPN's: `--lan` is for devices on a network the owner trusts.
export function getLanIps(interfaces = os.networkInterfaces()) {
  const ips = []
  for (const iface of Object.values(interfaces)) {
    for (const entry of iface ?? []) {
      if (entry.family === 'IPv4' && !entry.internal && PRIVATE_IPV4_RE.test(entry.address) && !ips.includes(entry.address)) {
        ips.push(entry.address)
      }
    }
  }
  return ips
}
