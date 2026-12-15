import { format } from 'util'
import { createRequire } from 'node:module'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import * as identityStore from '../storage/identity.js'
import { createMcpServer } from '../mcp/server.js'

const { version } = createRequire(import.meta.url)('../../package.json')

export async function cmdMcp({ safe = false } = {}) {
  // stdout carries the MCP protocol; anything else written there would corrupt it.
  const toStderr = (...args) => process.stderr.write(format(...args) + '\n')
  console.log = console.info = console.warn = console.debug = toStderr

  // An agent should be reachable without a separate setup step.
  identityStore.loadOrCreate()

  const { server, start, shutdown } = createMcpServer({ version, safe })
  let stopping = false
  const stop = async () => {
    if (stopping) return
    stopping = true
    await shutdown().catch(() => {})
    process.exit(0)
  }

  const transport = new StdioServerTransport()
  transport.onclose = stop
  process.stdin.on('end', stop)
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)

  await server.connect(transport)
  await start()
}
