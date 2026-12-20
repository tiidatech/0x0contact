import chalk from 'chalk'
import { buildInvitation, parseInvitation, rootKeyPair, routeKeyPair } from '../core/identity-v2.js'
import '../core/net-init.js' // before any DHT node: a sandbox may refuse to watch network interfaces
import { openRoute, sendToInvitation } from '../core/route-v2.js'
import { parseMessage } from '../core/message.js'
import * as rootIdentity from '../storage/root-identity.js'
import * as routes from '../storage/routes-v2.js'
import * as messagesStore from '../storage/messages.js'
import { scheduleAt } from '../core/expiry.js'
import { printable } from '../core/terminal-text.js'

// `c0x0 route …`: v2 key-bound routes (docs/adr/0005). Only registered when
// ZX0_IDENTITY_V2=on; nothing here touches number/PIN channels.

const gray = text => console.log(chalk.gray(text))
const EXPIRES = { '24h': 24 * 3600, '7d': 7 * 24 * 3600 }

function requireRoot() {
  const root = rootIdentity.load()
  if (!root) {
    gray('// no root identity. run: c0x0 route init')
    process.exit(1)
  }
  return root
}

export function cmdRouteInit() {
  if (rootIdentity.exists()) {
    gray('// root identity already exists')
  } else {
    rootIdentity.create()
    gray('// root identity created')
  }
  const fingerprint = rootKeyPair(rootIdentity.load()).publicKey.toString('hex').slice(0, 16)
  gray(`fingerprint  ${fingerprint}`)
}

export function cmdRouteNew({ request = false, expires } = {}) {
  const root = requireRoot()
  if (expires !== undefined && !Object.hasOwn(EXPIRES, expires)) {
    gray('// --expires must be 24h or 7d')
    process.exit(1)
  }
  const kind = request ? 'request' : 'direct'
  const exp = expires ? Math.floor(Date.now() / 1000) + EXPIRES[expires] : null
  const route = routes.create({ kind, exp })
  console.log(buildInvitation(routeKeyPair(root, route.index), { kind, exp }))
  gray(`// route ${route.index} open (${kind}${exp ? `, expires ${new Date(exp * 1000).toISOString()}` : ''})`)
  gray('// run: c0x0 route listen')
}

export function cmdRouteList() {
  const all = routes.list()
  if (all.length === 0) return gray('// no routes')
  const now = Math.floor(Date.now() / 1000)
  for (const r of all) {
    const state = r.status === 'open' && r.exp !== null && r.exp <= now ? 'expired' : r.status
    console.log(`${String(r.index).padStart(3)}  ${r.kind.padEnd(7)}  ${state}`)
  }
}

export function cmdRouteRevoke(index) {
  const n = Number(index)
  if (!Number.isSafeInteger(n) || !routes.revoke(n)) {
    gray('// no open route with that index')
    process.exit(1)
  }
  gray(`// route ${n} revoked`)
}

export async function cmdRouteListen() {
  const root = requireRoot()
  const open = routes.open()
  if (open.length === 0) {
    gray('// no open routes. run: c0x0 route new')
    process.exit(0)
  }
  const handles = []
  for (const route of open) {
    const historyKey = `v2:${routeKeyPair(root, route.index).publicKey.toString('hex')}`
    handles.push(await openRoute(root, route.index, conn => {
      // The sender's key is shown, not trusted: approving senders is C01's request flow.
      const senderKey = conn.remotePublicKey.toString('hex')
      conn.on('data', data => {
        const msg = parseMessage(data)
        if (!msg || msg.type !== 'message' || typeof msg.content !== 'string') return
        messagesStore.append(historyKey, { from: 'peer', content: msg.content, isMine: false, pubKeyHex: senderKey })
        console.log(chalk.gray(`[route ${route.index}] ${senderKey.slice(0, 16)} `) + printable(msg.content, { block: true }))
      })
    }))
    if (route.exp !== null) {
      const handle = handles[handles.length - 1]
      scheduleAt(route.exp * 1000, () => handle.close().catch(() => {}))
    }
  }
  gray(`// listening on ${handles.length} route(s). ctrl+c to stop`)
  process.on('SIGINT', async () => {
    for (const h of handles) await h.close().catch(() => {})
    process.exit(0)
  })
}

export async function cmdRouteSend(invitation, content) {
  const root = requireRoot()
  const parsed = parseInvitation(invitation)
  if (!parsed) {
    gray('// invalid or expired invitation')
    process.exit(1)
  }
  const contactIndex = routes.contactIndexFor(parsed.publicKey.toString('hex'))
  const { status, rejected } = await sendToInvitation(invitation, content, { rootSecret: root, contactIndex })
  if (rejected > 0) gray(`// ignored ${rejected} peer(s) that could not prove the route key`)
  if (status === 'sent') {
    messagesStore.append(`v2:${parsed.publicKey.toString('hex')}`, { from: 'me', content, isMine: true })
    gray('[sent]')
    process.exit(0)
  }
  gray('// not reached. the receiver is offline; nothing was queued')
  process.exit(1)
}
