import http from 'http'
import { createHash, timingSafeEqual } from 'crypto'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'

export const DEFAULT_PORT = 8790
const MAX_BODY_BYTES = 1024 * 1024
// Far above what one agent needs; keeps a runaway client from piling up waits.
const MAX_OPEN_REQUESTS = 64
// Connections are limited too, and given up when they send no complete request, so they cannot use up
// the process's open files.
const MAX_CONNECTIONS = 256
const HEADERS_TIMEOUT_MS = 10_000

const digest = value => createHash('sha256').update(value).digest()

// MCP over HTTP for one agent. Listens on this machine only; the owner puts HTTPS in front of it.
// The token comes as a Bearer header on /mcp (preferred: a header is not written to access logs
// and histories as an address is) or in the path (/mcp/<token>, for clients that take only a URL).
// currentToken() is asked on every request, so a replaced password stops working at once.
export async function startMcpHttp({ newServer, undelivered, currentToken, port = DEFAULT_PORT }) {
  const isToken = value => timingSafeEqual(digest(value), digest(currentToken()))
  let open = 0

  function allowed(req) {
    const { pathname } = new URL(req.url, 'http://localhost')
    if (pathname === '/mcp') return isToken(/^Bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? '')
    return pathname.startsWith('/mcp/') && isToken(pathname.slice('/mcp/'.length))
  }

  async function handle(req, res) {
    // AI clients call from programs, which send no Origin. A browser always does on such a request:
    // whatever page it shows (also one that rebinds a name to 127.0.0.1) gets nothing here.
    if (req.headers.origin !== undefined) return refuse(res, 403, 'Forbidden')
    let ok = false
    try { ok = allowed(req) } catch {}
    // The same answer for a wrong password and a wrong path, before anything of the body is read.
    if (!ok) return refuse(res, 404, 'Not found')
    // Stateless: there is no stream to open or session to end outside a request.
    if (req.method !== 'POST') return refuse(res, 405, 'Method not allowed', { Allow: 'POST' })
    if (open >= MAX_OPEN_REQUESTS) return refuse(res, 503, 'Too many open requests')
    open++
    res.once('close', () => { open-- })

    const body = await readJson(req)
    if (body === undefined) return refuse(res, 400, 'Expected JSON of at most 1 MB')

    const delivery = { messages: [], closed: res.closed }
    const server = newServer(delivery)
    // One plain answer instead of an event stream, which some tunnels hold back or refuse.
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    // Also when the client goes away: that ends a wait before it takes messages out of the inbox.
    res.once('close', () => {
      delivery.closed = true
      server.close().catch(() => {})
      if (!res.writableFinished) undelivered(delivery)
    })
    await server.connect(transport)
    await transport.handleRequest(req, res, body)
  }

  const server = http.createServer({ headersTimeout: HEADERS_TIMEOUT_MS, connectionsCheckingInterval: HEADERS_TIMEOUT_MS / 2 }, (req, res) => {
    handle(req, res).catch(() => { if (res.headersSent) res.destroy(); else refuse(res, 500, 'Internal error') })
  })
  server.maxConnections = MAX_CONNECTIONS
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  return {
    port: server.address().port,
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections() })
  }
}

function refuse(res, status, message, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', Connection: 'close', ...headers })
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }))
}

async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) return undefined
    chunks.push(chunk)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return undefined }
}
