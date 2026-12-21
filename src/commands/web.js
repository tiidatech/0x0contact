import chalk from 'chalk'
import open from 'open'
import { startWebServer, webUiBuilt } from '../web/server.js'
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
    web = await startWebServer(port, {
      lan,
      onError,
      // The link given to the program that opens the browser was used twice: someone else on this
      // machine may have read it there. What it opened is closed; this is the link to go on with.
      onLinkReused(scope) {
        console.log()
        gray('// the link was opened twice, so the open page was closed to be safe. open this one:')
        if (scope === 'local') console.log(chalk.white(`   ${web.localLink()}`))
        else printLanLinks()
      }
    })
  } catch (err) {
    if (err.code === 'EADDRINUSE') gray(`// port ${port} ${port < 65535 ? 'and the ones after it are' : 'is'} in use. try another: --port <number>`)
    else if (err.code === 'EACCES') gray(`// port ${port} cannot be used here. try another: --port <number>`)
    else gray(`// could not start: ${err.message}`)
    process.exit(1)
  }
  const { port: actualPort, lanIps } = web

  // Each link for another device works once and for ten minutes, and that device then stays in
  // for eight hours of its own: a link read off the network later opens nothing.
  function printLanLinks() {
    for (const link of web.lanLinks()) console.log(chalk.white(`   ${link}`))
  }

  // The signal handlers are in place before the first line that tells anyone the page is up.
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
  // New links without a terminal to press enter in (launchd, systemd, nohup): `kill -USR1 <pid>`.
  // They are printed where the first ones were. Windows has no such signal.
  const canSignal = process.platform !== 'win32'
  if (canSignal) {
    process.on('SIGUSR1', () => {
      if (stopping || lanIps.length === 0) return
      console.log()
      gray('// new links. each works once, for 10 minutes')
      printLanLinks()
    })
  }

  if (port !== 0 && actualPort !== port) gray(`// port ${port} in use, using ${actualPort}`)

  // Bound to 127.0.0.1: "localhost" may be another app on ::1, which would be given the link.
  console.log()
  console.log(chalk.gray('// local'))
  console.log(chalk.white(`   ${web.localLink()}`))

  if (lan) {
    console.log()
    if (lanIps.length > 0) {
      console.log(chalk.gray('// phone or another computer on the same wifi, or on your tailscale network (--lan)'))
      // Plain HTTP: the link, the session and every message cross the network readable.
      console.log(chalk.gray('// nothing on this link is hidden on the way: anyone on this network can read your messages,'))
      console.log(chalk.gray('// and can read and write as you while it is open. use it at home only, never on shared or public wifi.'))
      console.log(chalk.gray('// each link works once, for 10 minutes. each device then stays in for 8 hours.'))
      printLanLinks()
    } else {
      gray('// lan mode: no home, office or tailscale network found. only this machine can open the page.')
    }
  }

  console.log()
  const bySignal = canSignal ? `kill -USR1 ${process.pid}` : null
  if (lan && lanIps.length > 0 && process.stdin.isTTY) {
    console.log(chalk.gray(`// enter for new links${bySignal ? ` (or from elsewhere: ${bySignal})` : ''}, ctrl+c to stop`))
    process.stdin.on('data', () => { if (!stopping) printLanLinks() })
  } else if (lan && lanIps.length > 0 && bySignal) {
    console.log(chalk.gray(`// for new links: ${bySignal}. ctrl+c to stop`))
  } else {
    console.log(chalk.gray('// ctrl+c to stop'))
  }
  onNetworkNotPermitted(() => NOT_PERMITTED_LINES.forEach(gray))

  if (!noOpen) {
    // The program that opens the browser shows its arguments to everyone on this machine (`ps`),
    // so it is not given the session: its link holds a code that works once, for a minute.
    await open(web.openLink()).catch(() => {})
  }
}
