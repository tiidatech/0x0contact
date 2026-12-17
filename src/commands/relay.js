import relayServer from '../relay/server.cjs'
import { urlToken } from '../storage/url-token.js'
import { publicBase, stopper } from './mcp.js'

const DEFAULT_PORT = 8791

// For a 0x0 on a network that blocks UDP: run this where UDP works, and give that 0x0 the address.
export async function cmdRelay({ port = DEFAULT_PORT, url, newToken = false } = {}) {
  const base = url && publicBase(url)
  const password = urlToken('relay')
  const token = newToken ? password.replace() : password.loadOrCreate()
  const relay = await relayServer.startRelay({ port, currentToken: password.load }).catch(error => {
    if (error.code !== 'EADDRINUSE') throw error
    console.error(`// port ${port} is in use. stop what runs there, or choose another: --port <port>`)
    if (newToken) console.error(`// if it is this relay, the old address has stopped working and this is the new one:\nZX0_RELAY='${(base ?? `http://127.0.0.1:${port}`).replace(/^http/, 'ws')}#${token}'`)
    process.exit(1)
  })
  stopper(relay.close, async () => {})

  const local = `http://127.0.0.1:${relay.port}`
  const address = `${(base ?? local).replace(/^http/, 'ws')}#${token}`
  console.log(`// relay on ${local} (this machine only)`)
  if (!base) console.log('// put an HTTPS address in front of it and pass it as --url: https://0x0.contact/doc#relay')
  console.log('// for the 0x0 that cannot use UDP:')
  console.log(`ZX0_RELAY='${address}'`)
  console.log('// this is a password: whoever has it can use your connection. give it only to people you know well')
  console.log('// you can see who connects when, from which address. you cannot read messages. it writes no logs')
  console.log('// new password, old one stops working: --new-token. ctrl+c to stop')
}
