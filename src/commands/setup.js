import { markAgentHome } from '../storage/agent-home.js'
import chalk from 'chalk'
import { createRequire } from 'node:module'
import { buildLegacyUri, buildWebChatUrl } from '../core/uri.js'
import { ownAddress, MARK_LINE } from '../core/own-address.js'
import * as identityStore from '../storage/identity.js'
import { DATA_DIR } from '../storage/home.js'
import { webChatEnabled } from '../core/webrtc-host.js'
import { createPin, pinOptionsLine } from './pin.js'
import { labelText } from '../core/label.js'
import { publicRelays } from '../core/relay-setting.js'
import { isShortPin, shortPinsLine } from '../core/short-pins.js'
import * as pinsStore from '../storage/pins.js'

// First patched release per Node line (the October 2026 security fixes); keep in
// step with "engines" in package.json.
const MIN_NODE = { 22: [23, 4], 24: [22, 1], 26: [12, 1] }
const MIN_NODE_TEXT = Object.entries(MIN_NODE).map(([major, [minor, patch]]) => `${major}.${minor}.${patch}+`).join(', ')

export function nodeIsRecommended(version = process.versions.node) {
  const [major, minor, patch] = version.split('.').map(Number)
  const min = MIN_NODE[major]
  if (!min) return major > 26
  return minor > min[0] || (minor === min[0] && patch >= min[1])
}

const { version } = createRequire(import.meta.url)('../../package.json')

// One argument of a command line to paste: a --home path with a space in it (`Application
// Support`, a Windows home with a space in its name) would otherwise reach the server as two arguments.
export function shellWord(arg, platform = process.platform) {
  if (platform === 'win32') return /^[\w@%+=:,./\\-]+$/.test(arg) ? arg : `"${arg.replace(/"/g, '""')}"`
  if (/^[\w@%+=:,./-]+$/.test(arg)) return arg
  return `'${arg.replace(/'/g, `'\\''`)}'`
}

// How to register the MCP server on this OS (native Windows needs cmd /c before npx).
// Pinned to this version (never @latest), and to this data directory if one was chosen.
function mcpCommands() {
  const args = ['npx', '-y', `@0x0contact/c0x0@${version}`, 'mcp', ...(process.env.ZX0_HOME ? ['--home', DATA_DIR] : [])]
  const json = process.platform === 'win32'
    ? { command: 'cmd', args: ['/c', ...args] }
    : { command: args[0], args: args.slice(1) }
  const server = [json.command, ...json.args].map(arg => shellWord(arg)).join(' ')
  return { any: server, claude: `claude mcp add 0x0 -- ${server}`, codex: `codex mcp add 0x0 -- ${server}`, json }
}

// One step from nothing to a shareable address: create the number if needed,
// issue a PIN, and print how to keep receiving on it.
export async function cmdSetup({ label = '', expires, once, json = false } = {}) {
  // Before anything is created: parseExpiry throws on 30m, 0h or 53w (a stack trace here). On
  // stderr, so that stdout of --json stays empty.
  const problem = pinOptionsLine({ label, expires, once })
  if (problem) {
    console.error(problem)
    process.exit(1)
  }
  const { identity, created } = identityStore.loadOrCreate()
  // A number made here was made by whoever sets up an agent: the folder is that agent's own.
  if (created) markAgentHome()
  const pin = createPin({ label, expires, once })
  const address = ownAddress(identity.number, pin.value)
  const webChat = webChatEnabled() ? buildWebChatUrl(identity.number, pin.value) : null
  const mcp = mcpCommands()
  const nodeOk = nodeIsRecommended()
  // The new PIN is long; older ones of this home may not be.
  const shortPins = pinsStore.getActive().filter(isShortPin)

  if (json) {
    console.log(JSON.stringify({
      address,
      legacy_address: buildLegacyUri(identity.number, pin.value),
      ...(webChat ? { web_chat: webChat } : {}),
      number: identity.number,
      pin: pin.value,
      label: pin.label,
      expiry: pin.expiry,
      expires_at: pin.expiresAt ? new Date(pin.expiresAt).toISOString() : null,
      created_number: created,
      ...(shortPins.length ? { short_pins: shortPins.length } : {}),
      mcp,
      node: { version: process.versions.node, recommended: nodeOk }
    }, null, 2))
    return
  }

  console.log(chalk.gray('// your 0x0 contact'))
  console.log()
  console.log(chalk.gray('address  ') + chalk.white(address))
  if (webChat) console.log(chalk.gray('web chat ') + chalk.white(webChat))
  if (pin.label) console.log(chalk.gray('label    ') + labelText(pin.label))
  if (pin.expiry !== 'none') console.log(chalk.gray('expiry   ') + pin.expiry)
  console.log()
  console.log(chalk.gray(webChat
    ? '// anyone with this address can message you; people without 0x0 can use the web chat link.'
    : '// anyone with this address can message you.'))
  if (publicRelays()) console.log(chalk.gray('// public relays are on: whoever uses them to reach you needs them on too (ZX0_PUBLIC_RELAYS=on).'))
  if (address.includes('/a?r#')) console.log(chalk.gray(MARK_LINE))
  console.log(chalk.gray('// to receive, register the MCP server:'))
  console.log(chalk.gray('  any MCP client  ') + mcp.any)
  console.log(chalk.gray('  claude code     ') + mcp.claude)
  console.log(chalk.gray('  codex           ') + mcp.codex)
  console.log(chalk.gray('// most clients load a new MCP server in the next session; it listens on this PIN.'))
  console.log(chalk.gray('// without MCP, keep `c0x0 listen` running.'))
  if (shortPins.length) {
    console.log()
    console.log(chalk.gray(shortPinsLine(shortPins)))
  }
  if (!nodeOk) {
    console.log()
    console.log(chalk.gray(`// node ${process.versions.node} is older than recommended (${MIN_NODE_TEXT}). 0x0 still runs.`))
  }
}
