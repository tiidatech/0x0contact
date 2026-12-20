import chalk from 'chalk'
import open from 'open'
import { startWebServer, webUiBuilt, withWebSession } from '../web/server.js'
import * as identityStore from '../storage/identity.js'
import { checkConnectFiles } from '../storage/connect-files.js'
import * as receiverLock from '../storage/receiver-lock.js'
import { onNetworkNotPermitted, NOT_PERMITTED_LINES } from '../core/network-check.js'

const gray = line => console.log(chalk.gray(line))

// --port as typed: a whole number from 0 (any free port) to 65535, else null.
export function webPort(value) {
  const text = String(value ?? '').trim()
  if (!/^\d+$/.test(text)) return null
  const port = Number(text)
  return port <= 65535 ? port : null
}

export async function cmdWeb({ port: portOption = 3000, noOpen = false, lan = false } = {}) {
  const identity = identityStore.load()
  if (!identity) {
    console.log(chalk.gray('// not initialized. run: c0x0 init'))
    process.exit(1)
  }
  checkConnectFiles()

  const port = webPort(portOption)
  if (port === null) {
    gray('// --port takes a number from 0 to 65535')
    process.exit(1)
  }

  // The page receives on every PIN, as listen and mcp do: one of them per home (receiver-lock.js).
  receiverLock.acquireOrExit({ command: 'web' }, gray)

  console.log(chalk.gray('// starting c0x0 web...'))
  if (!webUiBuilt()) gray('// the page is not built here. run: npm run build:web')

  // One line for a command from the page that failed; the server keeps running.
  const onError = (msg, err) => {
    const cmd = typeof msg?.cmd === 'string' ? msg.cmd.slice(0, 40) : 'command'
    gray(`// ${cmd} failed: ${String(err?.message ?? err).split('\n')[0].slice(0, 200)}`)
  }

  let web
  try {
    web = await startWebServer(port, { lan, onError })
  } catch (err) {
    if (err.code === 'EADDRINUSE') gray(`// port ${port} ${port < 65535 ? 'and the ones after it are' : 'is'} in use. try another: --port <number>`)
    else if (err.code === 'EACCES') gray(`// port ${port} cannot be used here. try another: --port <number>`)
    else gray(`// could not start: ${err.message}`)
    process.exit(1)
  }
  const { port: actualPort, lanIps, sessionToken } = web
  // Bound to 127.0.0.1: "localhost" may be another app on ::1, which would be given the link.
  const local = withWebSession(`http://127.0.0.1:${actualPort}`, sessionToken)

  if (port !== 0 && actualPort !== port) gray(`// port ${port} in use, using ${actualPort}`)

  console.log()
  console.log(chalk.gray('// local'))
  console.log(chalk.white(`   ${local}`))

  if (lan) {
    console.log()
    if (lanIps.length > 0) {
      console.log(chalk.gray('// mobile (same wifi) — lan mode enabled'))
      // Plain HTTP: the messages and the link (with its session) cross the network readable.
      console.log(chalk.gray('// not encrypted on the network: anyone on this wifi could read your messages'))
      console.log(chalk.gray('// and take the link to read and send as you. trusted networks only.'))
      for (const ip of lanIps) {
        console.log(chalk.white(`   ${withWebSession(`http://${ip}:${actualPort}`, sessionToken)}`))
      }
    } else {
      gray('// lan mode: no local network found. only this machine can open the page.')
    }
  }

  console.log()
  console.log(chalk.gray('// ctrl+c to stop'))
  onNetworkNotPermitted(() => NOT_PERMITTED_LINES.forEach(gray))

  let stopping = false
  const stop = async () => {
    if (stopping) return
    stopping = true
    process.stdout.on('error', () => {}) // a terminal that was closed cannot be written to
    console.log()
    gray('// stopping...')
    // Do not hang on a stuck connection: give up after a few seconds.
    await Promise.race([web.close(), new Promise(resolve => setTimeout(resolve, 3000).unref())])
    process.exit(0)
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  process.on('SIGHUP', stop) // the terminal was closed

  if (!noOpen) {
    await open(local).catch(() => {})
  }
}
