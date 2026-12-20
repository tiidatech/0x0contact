import http from 'http'
import { EventEmitter } from 'events'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { randomBytes, timingSafeEqual } from 'crypto'
import { fileURLToPath } from 'url'
import express from 'express'
import { WebSocketServer } from 'ws'
import { createApiHandler } from './api.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DIST = path.resolve(__dirname, '../../dist/web')
const SESSION_PROTOCOL_PREFIX = '0x0-session.'

export function createWebSessionToken(randomBytesImpl = randomBytes) {
  return randomBytesImpl(32).toString('base64url')
}

export function withWebSession(baseUrl, sessionToken) {
  return `${baseUrl.replace(/\/$/, '')}/#session=${encodeURIComponent(sessionToken)}`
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
  if (typeof actual !== 'string' || typeof expected !== 'string') return false
  const actualBytes = Buffer.from(actual)
  const expectedBytes = Buffer.from(expected)
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes)
}

export function isAllowedWebSocketOrigin(origin, { port, lanIps = [] }) {
  if (typeof origin !== 'string') return false
  let parsed
  try {
    parsed = new URL(origin)
  } catch {
    return false
  }

  if (parsed.protocol !== 'http:' || parsed.username || parsed.password ||
      parsed.pathname !== '/' || parsed.search || parsed.hash) return false
  const originPort = parsed.port || '80'
  if (originPort !== String(port)) return false

  const allowedHosts = new Set(['localhost', '127.0.0.1', ...lanIps])
  return allowedHosts.has(parsed.hostname)
}

export function authorizeWebSocketUpgrade(request, options) {
  const { sessionToken, port, lanIps = [] } = options
  if (!isAllowedWebSocketOrigin(request.headers.origin, { port, lanIps })) return false
  const protocol = sessionProtocol(request)
  if (!protocol) return false
  return sameToken(protocol.slice(SESSION_PROTOCOL_PREFIX.length), sessionToken)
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
    if (initial) reply('init', { data: initial })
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

export async function startWebServer(
  port = 3000,
  { lan = false, sessionToken = createWebSessionToken(), onError } = {}
) {
  const app = express()

  // ビルド済みフロントエンド配信。The UI has one page (its views live in the fragment), so a
  // path that is not a built file is a 404, not the page.
  app.use(express.static(DIST))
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

  const host = lan ? '0.0.0.0' : '127.0.0.1'
  const lanIps = lan ? getLanIps() : []
  const actualPort = await listenOnFreePort(server, port, host)
  server.on('error', () => {}) // after it listens, an error must not end the process

  // The web UI is an inbox: it receives on every PIN, not only the one on screen.
  const hub = createEngineHub({ onError })
  void hub.engine.listenAll().catch(() => {})
  wss.on('connection', ws => hub.add(ws))

  server.on('upgrade', (request, socket, head) => {
    if (!authorizeWebSocketUpgrade(request, { sessionToken, port: actualPort, lanIps })) {
      rejectUpgrade(socket)
      return
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request)
    })
  })

  // Tabs are told the server stopped (so they stop reconnecting), then the connections and the server close.
  async function close() {
    for (const ws of wss.clients) ws.close(STOPPED_CLOSE_CODE, 'stopped')
    await hub.engine.shutdown().catch(() => {})
    await new Promise(resolve => wss.close(() => resolve()))
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(() => resolve()))
  }

  return { server, wss, port: actualPort, lan, lanIps, sessionToken, engine: hub.engine, close }
}

export function getLanIps() {
  const interfaces = os.networkInterfaces()
  const ips = []
  for (const iface of Object.values(interfaces)) {
    for (const entry of iface ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) {
        ips.push(entry.address)
      }
    }
  }
  return ips
}
