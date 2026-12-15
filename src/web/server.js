import http from 'http'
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

export async function startWebServer(
  port = 3000,
  { lan = false, sessionToken = createWebSessionToken() } = {}
) {
  const app = express()

  // ビルド済みフロントエンド配信
  app.use(express.static(DIST))
  app.get('/{*splat}', (_req, res) => res.sendFile(path.join(DIST, 'index.html')))

  const server = http.createServer(app)

  // WebSocket はHTTP配信と分離して認証し、成功後にだけローカルデータを渡す。
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 1024 * 1024,
    handleProtocols(protocols) {
      return protocols.has('0x0-v1') ? '0x0-v1' : false
    }
  })
  wss.on('connection', (ws) => {
    // The web UI is an inbox: it receives on every PIN, not only the one on screen.
    createApiHandler(ws).listenAll()
  })

  const host = lan ? '0.0.0.0' : '127.0.0.1'
  const lanIps = lan ? getLanIps() : []
  return new Promise((resolve, reject) => {
    server.listen(port, host, () => {
      const address = server.address()
      const actualPort = typeof address === 'object' && address ? address.port : port

      server.on('upgrade', (request, socket, head) => {
        if (!authorizeWebSocketUpgrade(request, { sessionToken, port: actualPort, lanIps })) {
          rejectUpgrade(socket)
          return
        }
        wss.handleUpgrade(request, socket, head, (ws) => {
          wss.emit('connection', ws, request)
        })
      })

      resolve({ server, wss, port: actualPort, lan, lanIps, sessionToken })
    })
    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        resolve(startWebServer(port + 1, { lan, sessionToken }))
      } else {
        reject(err)
      }
    })
  })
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
