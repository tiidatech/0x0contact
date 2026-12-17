// From 0x0's cli/src/relay/client.cjs.
const http = require('http')
const https = require('https')
const tls = require('tls')

// An HTTPS_PROXY that only does CONNECT, as agent sandboxes have. Only for wss://: the proxy would
// read the password otherwise.
function proxyAgent ({ protocol, hostname: target }) {
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy
  const except = (process.env.NO_PROXY || process.env.no_proxy || '').split(',').map(name => name.trim().replace(/^\*?\./, '').replace(/:\d+$/, '')).filter(Boolean)
  if (protocol !== 'wss:' || !proxy || except.some(name => name === '*' || target === name || target.endsWith(`.${name}`))) return undefined
  const { hostname, port, username, password } = new URL(proxy)
  const headers = username ? { 'Proxy-Authorization': `Basic ${Buffer.from(`${decodeURIComponent(username)}:${decodeURIComponent(password)}`).toString('base64')}` } : {}
  const agent = new https.Agent()
  agent.createConnection = (options, callback) => {
    const request = http.request({ host: hostname, port, method: 'CONNECT', path: `${options.host}:${options.port}`, headers, agent: false })
    request.once('error', callback)
    request.once('connect', (response, socket) => {
      if (response.statusCode !== 200) return callback(new Error(`proxy answered ${response.statusCode}`))
      callback(null, tls.connect({ socket, servername: options.servername || options.host }))
    })
    request.end()
  }
  return agent
}

module.exports = { proxyAgent }
