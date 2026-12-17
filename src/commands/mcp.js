import { format } from 'util'
import { createRequire } from 'node:module'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import * as identityStore from '../storage/identity.js'
import { createMcpAgent } from '../mcp/server.js'
import { DEFAULT_PORT, startMcpHttp } from '../mcp/http.js'
import { urlToken } from '../storage/url-token.js'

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

export async function cmdMcp({ safe = false, http, url, newToken = false } = {}) {
  if (http !== undefined) return serveHttp({ safe, port: http === true ? undefined : http, url, newToken })
  if (url || newToken) throw new Error('--url and --new-token need --http')

  // stdout carries the MCP protocol; anything else written there would corrupt it.
  const toStderr = (...args) => process.stderr.write(format(...args) + '\n')
  console.log = console.info = console.warn = console.debug = toStderr

  // An agent should be reachable without a separate setup step.
  identityStore.loadOrCreate()

  const { newServer, start, shutdown } = createMcpAgent({ version, safe })
  const stop = stopper(() => {}, shutdown)

  const transport = new StdioServerTransport()
  transport.onclose = stop
  process.stdin.on('end', stop)

  await newServer().connect(transport)
  await start()
}

// For an AI that runs somewhere else: 0x0 stays on this machine, the AI connects to it over HTTPS.
async function serveHttp({ safe, port = DEFAULT_PORT, url, newToken }) {
  const base = url && publicBase(url)
  identityStore.loadOrCreate()
  const token = newToken ? mcpToken.replace() : mcpToken.loadOrCreate()
  const agent = createMcpAgent({ version, safe, remote: true })
  const { newServer, undelivered } = agent
  const server = await startMcpHttp({ newServer, undelivered, currentToken: mcpToken.load, port }).catch(error => {
    if (error.code !== 'EADDRINUSE') throw error
    console.error(`// port ${port} is in use. stop what runs there, or choose another: --http <port>`)
    if (newToken) console.error(`// if it is 0x0 with this data directory, the old URL has stopped working and this is the new one:\n${base ?? `http://127.0.0.1:${port}`}/mcp/${token}`)
    process.exit(1)
  })
  stopper(server.close, agent.shutdown)

  const local = `http://127.0.0.1:${server.port}`
  console.log(`// waiting for your AI on ${local} (this machine only)`)
  if (!base) console.log('// to let an AI elsewhere in, put an HTTPS address in front of it: https://0x0.contact/doc#remote')
  console.log('// connector URL. it is a password: whoever has it can read and send your messages')
  console.log(`${base ?? local}/mcp/${token}`)
  if (!safe) console.log('// without --safe, that includes stored history')
  console.log('// new URL, old one stops working: --new-token. ctrl+c to stop')
  await agent.start()
}

export function publicBase(url) {
  let parsed
  try { parsed = new URL(url) } catch { throw new Error(`not a URL: ${url}`) }
  if (parsed.protocol !== 'https:') throw new Error('--url must start with https://, or the password in it could be read on the way')
  return parsed.origin + parsed.pathname.replace(/\/+$/, '')
}
