// A stand-in for Hyperswarm whose DHT node lives in a relay reached over a WebSocket (ADR 0014). Each connection to the relay gets a fresh inner Hyperswarm; what was joined is joined
// again after a drop. Secret keys stay here.
const EventEmitter = require('events')
const http = require('http')
const https = require('https')
const tls = require('tls')
const WebSocket = require('ws')
const RelayedDHT = require('./dht/index.cjs')
const RelayStream = require('./dht/ws.cjs')

const MAX_RETRY_MS = 30_000
const MAX_FRAME_BYTES = 16 * 1024 * 1024

// An HTTPS_PROXY that only does CONNECT, as agent sandboxes have. Only for wss://: the proxy would
// read the password otherwise.
const PROXY_TIMEOUT_MS = 30_000 // Muse took up to 18 s to open one

function proxyAgent ({ protocol, hostname: target }, timeoutMs = PROXY_TIMEOUT_MS) {
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy
  const except = (process.env.NO_PROXY || process.env.no_proxy || '').split(',').map(name => name.trim().replace(/^\*?\./, '').replace(/:\d+$/, '')).filter(Boolean)
  if (protocol !== 'wss:' || !proxy || except.some(name => name === '*' || target === name || target.endsWith(`.${name}`))) return undefined
  const { protocol: scheme, hostname, port, username, password } = new URL(proxy)
  const headers = username ? { 'Proxy-Authorization': `Basic ${Buffer.from(`${decodeURIComponent(username)}:${decodeURIComponent(password)}`).toString('base64')}` } : {}
  const agent = new https.Agent()
  // For when the WebSocket is closed or timed out first: otherwise the proxy keeps the line, and may
  // allow only a few.
  agent.giveUp = () => {}
  agent.createConnection = (options, callback) => {
    // A proxy given as https:// is spoken to over TLS, so its user and password are not readable
    // on the way to it. Any other kind (socks…) gets nothing: not the password either.
    if (scheme !== 'http:' && scheme !== 'https:') return process.nextTick(callback, new Error('HTTPS_PROXY must start with http:// or https://'))
    const secure = scheme === 'https:'
    const host = hostname.replace(/^\[|\]$/g, '')
    const request = (secure ? https : http).request({ host, port: port || (secure ? 443 : 80), method: 'CONNECT', path: `${options.host}:${options.port}`, headers, agent: false })
    // Without an answer the WebSocket would wait for ever: its own timeout starts with a socket.
    const late = setTimeout(() => request.destroy(new Error('the proxy did not answer')), timeoutMs)
    request.once('error', (err) => { clearTimeout(late); callback(err) })
    request.once('close', () => clearTimeout(late))
    agent.giveUp = () => request.destroy()
    request.once('connect', (response, socket) => {
      agent.giveUp = () => socket.destroy()
      if (response.statusCode !== 200) return callback(new Error(`proxy answered ${response.statusCode}`))
      callback(null, tls.connect({ socket, servername: options.servername || options.host }))
    })
    request.end()
  }
  return agent
}

// wss://host/path#<password>. The password goes into a header, not into the address that servers on
// the way may log. Without TLS only on this machine: the password would be readable.
function parseRelayUrl (text) {
  let url
  try { url = new URL(text) } catch { throw new Error('ZX0_RELAY is not an address: expected wss://host#password') }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'wss:' && !(url.protocol === 'ws:' && local)) throw new Error('ZX0_RELAY must start with wss://')
  const token = url.hash.slice(1)
  if (!/^[\w-]+$/.test(token)) throw new Error('ZX0_RELAY has no password: expected wss://host#password')
  url.hash = ''
  return { url: url.href, token }
}

class RelaySwarm extends EventEmitter {
  // prepare(conn, ready, info): what happens on a connection before it is handed over
  constructor (Hyperswarm, { seed, url, prepare = (conn, ready) => ready() }) {
    super()
    this.keyPair = RelayedDHT.keyPair(seed)
    this.destroyed = false
    // What network-check.js watches: here, "answers" means the relay is connected.
    this.dht = { stats: { requests: { responses: 0 } } }
    this._Hyperswarm = Hyperswarm
    Object.assign(this, parseRelayUrl(url))
    this._prepare = prepare
    this._joined = new Set()
    this._inner = null
    this._retryMs = 500
    this._timer = null
    this._connect()
  }

  _connect () {
    const agent = proxyAgent(new URL(this.url))
    const socket = this._socket = new WebSocket(this.url, {
      agent,
      handshakeTimeout: 10_000,
      maxPayload: MAX_FRAME_BYTES,
      perMessageDeflate: false,
      headers: { Authorization: `Bearer ${this.token}` }
    })
    socket.on('error', () => {})
    const lost = () => {
      if (this._socket !== socket) return
      this._socket = null
      const inner = this._inner
      this._inner = null
      for (const entry of this._joined) entry.session = null
      inner?.destroy({ force: true }).catch(() => {})
      if (this.destroyed) return
      this._timer = setTimeout(() => this._connect(), this._retryMs * (0.5 + Math.random()))
      this._retryMs = Math.min(this._retryMs * 2, MAX_RETRY_MS)
    }
    socket.on('close', () => { agent?.giveUp(); lost() })
    socket.on('open', () => {
      if (this.destroyed) return socket.close()
      this._retryMs = 500
      this.dht.stats.requests.responses++
      const stream = new RelayStream(true, socket)
      stream.on('error', () => {})
      stream.on('close', () => socket.terminate())
      const dht = new RelayedDHT(stream)
      this._inner = new this._Hyperswarm({ dht, keyPair: this.keyPair })
      this._inner.on('connection', (conn, info) => this._prepare(conn, () => this.emit('connection', conn, info), info))
      for (const entry of this._joined) this._start(entry)
    })
  }

  _start (entry) {
    entry.session = this._inner.join(entry.topic, entry.options)
    entry.session.flushed().then((ok) => { if (ok !== false) entry.flushed() }, () => {})
  }

  join (topic, options) {
    const entry = { topic, options, session: null }
    const ready = new Promise(resolve => { entry.flushed = resolve })
    this._joined.add(entry)
    if (this._inner) this._start(entry)
    return {
      flushed: () => ready,
      refresh: async (next) => {
        entry.options = { ...entry.options, ...next }
        return entry.session?.refresh(entry.options)
      },
      destroy: async () => {
        this._joined.delete(entry)
        return entry.session?.destroy()
      }
    }
  }

  async destroy () {
    if (this.destroyed) return
    this.destroyed = true
    clearTimeout(this._timer)
    const inner = this._inner
    // Give the relay a moment to withdraw the announcement, then drop the line.
    if (inner) await Promise.race([inner.destroy().catch(() => {}), new Promise(resolve => setTimeout(resolve, 1_000))])
    this._socket?.terminate()
  }
}

module.exports = { RelaySwarm, parseRelayUrl, proxyAgent }
