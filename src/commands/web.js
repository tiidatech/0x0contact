import chalk from 'chalk'
import open from 'open'
import { startWebServer, withWebSession } from '../web/server.js'
import * as identityStore from '../storage/identity.js'

export async function cmdWeb({ port = 3000, noOpen = false, lan = false } = {}) {
  const identity = identityStore.load()
  if (!identity) {
    console.log(chalk.gray('// not initialized. run: 0x0 init'))
    process.exit(1)
  }

  console.log(chalk.gray('// starting 0x0 web...'))

  const { port: actualPort, lanIps, sessionToken } = await startWebServer(port, { lan })
  const localhost = withWebSession(`http://localhost:${actualPort}`, sessionToken)

  console.log()
  console.log(chalk.gray('// local'))
  console.log(chalk.white(`   ${localhost}`))

  if (lan) {
    if (lanIps.length > 0) {
      console.log()
      console.log(chalk.gray('// mobile (same wifi) — lan mode enabled'))
      console.log(chalk.gray('// anyone on this network with the link can read and send your messages. trusted networks only.'))
      for (const ip of lanIps) {
        console.log(chalk.white(`   ${withWebSession(`http://${ip}:${actualPort}`, sessionToken)}`))
      }
    }
  }

  console.log()
  console.log(chalk.gray('// ctrl+c to stop'))

  if (!noOpen) {
    await open(localhost)
  }
}
