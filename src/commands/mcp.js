import { format } from 'util'
import net from 'net'
import { createRequire } from 'node:module'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import * as identityStore from '../storage/identity.js'
import { createMcpAgent } from '../mcp/server.js'
import { DEFAULT_PORT, startMcpHttp } from '../mcp/http.js'
import { urlToken } from '../storage/url-token.js'
import * as receiverLock from '../storage/receiver-lock.js'
import { checkConnectFiles } from '../storage/connect-files.js'
import { ownerApproves } from '../core/safe-mode.js'

const mcpToken = urlToken('mcp')

const { version } = createRequire(import.meta.url)('../../package.json')

export function stopper(stopFirst, shutdown) {
  let stopping = false
  const stop = async () => {
    if (stopping) return
    stopping = true
    await stopFirst()
    await shutdown().catch(() => {})
    process.exit(0)
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  return stop
}

export async function cmdMcp({ safe = false, http, url, newToken = false, ownerApproves: ownerFlag = false } = {}) {
  const owner = ownerApproves({ flag: ownerFlag, safe })
  if (http !== undefined) return serveHttp({ safe, owner, port: http === true ? undefined : http, url, newToken })
  if (url || newToken) exitWith('// --url and --new-token go with --http')

  // stdout carries the MCP protocol; anything else written there would corrupt it.
  const toStderr = (...args) => process.stderr.write(format(...args) + '\n')
  console.log = console.info = console.warn = console.debug = toStderr

  // An agent should be reachable without a separate setup step.
  identityStore.loadOrCreate()
  checkConnectFiles()
  // Safe Mode leaves public PINs alone, so `approve` may still answer there (receiver-lock.js).
  receiverLock.acquireOrExit({ command: 'mcp', isPublic: !safe })

  const { newServer, start, shutdown } = createMcpAgent({ version, safe, ownerApproves: owner })
  const stop = stopper(() => {}, shutdown)

  const transport = new StdioServerTransport()
  transport.onclose = stop
  process.stdin.on('end', stop)

  await newServer().connect(transport)
  await start()
}

// For an AI that runs somewhere else: 0x0 stays on this machine, the AI connects to it over HTTPS.
async function serveHttp({ safe, owner, port = DEFAULT_PORT, url, newToken }) {
  const base = url && publicBase(url)
  identityStore.loadOrCreate()
  checkConnectFiles()
  // A running server reads the password on each request: --new-token replaces it for that one too.
  const token = newToken ? mcpToken.replace() : mcpToken.loadOrCreate()
  // The lock before the port: a second server of this home says that one runs, on any port.
  const busy = receiverLock.acquire({ command: 'mcp', isPublic: !safe })
  if (busy) {
    console.error(receiverLock.busyLine(busy))
    if (newToken) {
      // Most likely on the port given here, when something answers there.
      const where = busy.command === 'mcp' && await portTaken(port) ? `http://127.0.0.1:${port}` : 'http://127.0.0.1:<its port>'
      console.error(`// the password was replaced: if that is 0x0 with --http, its old URL has stopped working and this is the new one:\n${base ?? where}/mcp/${token}`)
    }
    process.exit(1)
  }
  const agent = createMcpAgent({ version, safe, remote: true, ownerApproves: owner })
  const { newServer, undelivered } = agent
  const server = await startMcpHttp({ newServer, undelivered, currentToken: mcpToken.load, port }).catch(error => {
    if (error.code !== 'EADDRINUSE') throw error
    console.error(`// port ${port} is in use. stop what runs there, or choose another: --http <port>`)
    process.exit(1)
  })
  stopper(server.close, agent.shutdown)

  const local = `http://127.0.0.1:${server.port}`
  console.log(`// waiting for your AI on ${local} (this machine only)`)
  if (!base) console.log('// to let an AI elsewhere in, put an HTTPS address in front of it: https://0x0.contact/doc#remote')
  console.log('// connector URL. it is a password: whoever has it can read and send your messages')
  console.log(`${base ?? local}/mcp/${token}`)
  if (!safe) console.log('// without --safe, that includes stored history')
  if (owner) console.log('// only you let a new device in: c0x0 devices')
  console.log('// new URL, old one stops working: --new-token. ctrl+c to stop')
  await agent.start()
}

// Whether something already listens on `port` of this machine (0: never).
function portTaken(port) {
  return new Promise(resolve => {
    const probe = net.createServer()
    probe.once('error', error => resolve(error.code === 'EADDRINUSE'))
    try { probe.listen(Number(port), '127.0.0.1', () => probe.close(() => resolve(false))) } catch { resolve(false) }
  })
}

function exitWith(line) {
  console.error(line)
  process.exit(1)
}

// The address given with --url, without a trailing slash; a wrong one ends the command (mcp, relay).
export function publicBase(url) {
  let parsed
  try { parsed = new URL(url) } catch { exitWith(`// --url: not an address: ${url}`) }
  if (parsed.protocol !== 'https:') exitWith('// --url must start with https://, or the password in it could be read on the way')
  return parsed.origin + parsed.pathname.replace(/\/+$/, '')
}
