// The relay (`c0x0 relay`): it has UDP and joins the DHT for 0x0s that do not. Run by the person who
// needs it or someone they know well, never by us (ADR 0014). It writes no logs and stores nothing.
// Listens on this machine only; the owner puts HTTPS in front of it.
const http = require('http')
const { createHash, timingSafeEqual } = require('crypto')
const { WebSocketServer } = require('ws')
const DHT = require('hyperdht')
const { relay } = require('./dht/index.cjs')
const RelayStream = require('./dht/ws.cjs')

const LIMITS = {
  sessions: 256, // a 0x0 opens one per PIN or contact
  bytesPerSecond: 1024 * 1024, // per session, in each direction
  burstBytes: 8 * 1024 * 1024,
  unsentBytes: 1024 * 1024, // not read by the client yet: peers have to wait. Four times that ends the session
  pool: 128 * 1024 * 1024, // not taken by peers yet, all sessions together
  frameBytes: 1024 * 1024,
  helloMs: 10_000,
  checkMs: 15_000
}

const digest = value => createHash('sha256').update(String(value)).digest()

// A bucket of bytes that fills up again. Answers for how many ms to wait.
function allowance ({ bytesPerSecond, burstBytes }) {
  let left = burstBytes
  let at = Date.now()
  return (bytes) => {
    const now = Date.now()
    left = Math.min(burstBytes, left + (now - at) / 1000 * bytesPerSecond) - bytes
    at = now
    return left < 0 ? Math.min(-left / bytesPerSecond * 1000, 60_000) : 0
  }
}

// currentToken() is asked on every connection and again while one is open, so a replaced password
// ends the old sessions. onFrame and onSession are for tests.
async function startRelay ({ port = 0, currentToken, bootstrap, limits, onFrame, onSession } = {}) {
  const max = { ...LIMITS, ...limits }
  const dht = new DHT(bootstrap ? { bootstrap } : {})
  dht.setMaxListeners(0)
  const isToken = (value) => {
    try { return timingSafeEqual(digest(value), digest(currentToken())) } catch { return false }
  }
  // The same answer to anything that is not a client with the password.
  const server = http.createServer({ headersTimeout: max.helloMs, requestTimeout: max.helloMs, connectionsCheckingInterval: max.helloMs / 2 }, (req, res) => {
    res.writeHead(404, { Connection: 'close' })
    res.end()
  })
  server.maxConnections = max.sessions * 2
  const pool = { used: 0, max: max.pool }
  const sockets = new WebSocketServer({ noServer: true, maxPayload: max.frameBytes, perMessageDeflate: false })
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {})
    const token = /^Bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1]
    const status = !token || !isToken(token) ? '404 Not Found' : sockets.clients.size >= max.sessions ? '503 Service Unavailable' : null
    if (status) {
      // No HTTP timeout watches over this socket any more, and the other side may never close it.
      setTimeout(() => socket.destroy(), 1_000)
      return socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy())
    }
    sockets.handleUpgrade(req, socket, head, (ws) => serve(ws, token))
  })

  function serve (socket, token) {
    socket.on('error', () => {})
    let node = null
    let resume = null
    const reasons = new Set()
    const pause = (reason, on) => {
      if (on) reasons.add(reason)
      else reasons.delete(reason)
      if (reasons.size) socket.pause()
      else socket.resume()
    }
    const fromClient = allowance(max)
    const fromPeers = allowance(max)

    // Too fast: stop reading until it is earned back. A frame over the burst cannot come (maxPayload).
    socket.on('message', (data) => {
      onFrame?.('in', Buffer.from(data))
      const wait = fromClient(data.byteLength)
      if (wait <= 0 || resume !== null) return
      pause('rate', true)
      resume = setTimeout(() => { resume = null; pause('rate', false) }, wait)
    })
    // What peers send does not count against the client: anyone who knows the topic can send.
    const received = (bytes) => Math.max(fromPeers(bytes), socket.bufferedAmount > max.unsentBytes ? 100 : 0)
    const send = socket.send.bind(socket)
    socket.send = (data, ...rest) => {
      if (socket.bufferedAmount > 4 * max.unsentBytes) return socket.terminate()
      onFrame?.('out', Buffer.from(data))
      send(data, ...rest)
    }

    const check = setInterval(() => { 
      if (!isToken(token)) return socket.terminate()
      node?.measure()
    }, max.checkMs)
    const hello = setTimeout(() => socket.terminate(), max.helloMs)
    socket.on('close', () => { clearInterval(check); clearTimeout(hello); clearTimeout(resume) })

    const stream = new RelayStream(false, socket)
    stream.on('error', () => {})
    relay(dht, stream, { ...(bootstrap ? { address: () => true } : {}), ...limits, pool, received, pause: on => pause('peers', on) }).then((served) => {
      node = served
      clearTimeout(hello)
      onSession?.(node)
    }, () => {})
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  }).catch(async (error) => { await dht.destroy({ force: true }); throw error })

  return {
    dht,
    port: server.address().port,
    async close () {
      for (const socket of sockets.clients) socket.terminate()
      server.close()
      server.closeAllConnections()
      await dht.destroy({ force: true })
    }
  }
}

module.exports = { startRelay }
