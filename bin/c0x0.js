#!/usr/bin/env node
import { InvalidArgumentError, program } from 'commander'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import { applySafeModeEnv, SAFE_SUMMARY } from '../src/core/safe-mode.js'
import { processTitle } from '../src/core/process-title.js'

const { version } = createRequire(import.meta.url)('../package.json')

// Load a command module only when that command runs, so `npx … setup` does not
// pull in the MCP SDK, express, or hyperswarm it never uses.
const cmd = (file, name) => async (...args) =>
  (await import(`../src/commands/${file}.js`))[name](...args)

program
  .name('c0x0')
  .description('contact channel for AI agents and humans — share a number + PIN, revoke when done')
  .version(version)
  .option('--home <dir>', 'keep 0x0 data in <dir> instead of ~/.0x0 (same as ZX0_HOME)')
  // Commands are imported after this runs, so the storage modules see the directory.
  .hook('preAction', (_, command) => {
    const { home } = program.opts()
    if (home) process.env.ZX0_HOME = home
    if (command.opts().safe) applySafeModeEnv()
    hideArguments(command, home)
  })

// Every user of this machine can read a process's command line (`ps`), and an address, a PIN or a
// message may be in it. From here on it shows the command's name, the flags that say how it runs
// and --home, which is no secret (core/process-title.js).
function hideArguments(command, home) {
  try { process.title = processTitle(command, { home }) } catch {}
}

program
  .command('init')
  .description('initialize 0x0 and generate your number')
  .action(cmd('init', 'cmdInit'))

program
  .command('whoami')
  .description('show your number and active pins')
  .action(cmd('whoami', 'cmdWhoami'))

program
  .command('name [name]')
  .description('show or set the name people you talk to see (up to 25 characters)')
  .option('--clear', 'stop showing a name')
  .action(cmd('name', 'cmdName'))

program
  .command('renew')
  .description('renew your number (revokes all PINs; asks first)')
  .option('-y, --yes', 'renew without asking')
  .action(cmd('renew', 'cmdRenew'))

const migrate = program.command('migrate').description('run additive local migrations')

migrate
  .command('identity')
  .description('inspect or apply the local HumanIdentity sidecar migration')
  .option('--apply', 'write the local HumanIdentity sidecar')
  .option('--json', 'print a machine-readable non-sensitive report')
  .action(cmd('migration', 'cmdMigrateIdentity'))

migrate
  .command('preflight')
  .description('inspect legacy contacts, pins, messages, and queue without writing')
  .option('--json', 'print a machine-readable non-sensitive report')
  .action(cmd('migration', 'cmdMigratePreflight'))

// pin subcommands
const pin = program.command('pin').description('manage PINs')

const pinNew = cmd('pin', 'cmdPinNew')
pin
  .command('new')
  .description('create a new PIN')
  .option('-l, --label <label>', 'label for this PIN')
  .option('-e, --expires <duration>', 'lifetime from 1h up to 52w (e.g. 24h, 7d, 2w)')
  .option('--once', 'expire after receiving one message')
  .option('--public', 'public PIN for requests (SNS / business card)')
  .action((opts) => pinNew({ ...opts, lobby: !!opts.public }))

pin
  .command('list')
  .description('list your active PINs')
  .action(cmd('pin', 'cmdPinList'))

pin
  .command('rotate <pin>')
  .description('rotate a PIN (generates new value)')
  .action(cmd('pin', 'cmdPinRotate'))

pin
  .command('revoke <pin>')
  .description('revoke a PIN immediately')
  .action(cmd('pin', 'cmdPinRevoke'))

pin
  .command('info <pin>')
  .description('show PIN details')
  .action(cmd('pin', 'cmdPinInfo'))

// An address (https://0x0.contact/a#<number>/<pin>, 0x0://<number>/<pin> or <number>/<pin>) can stand
// in for <number> <pin> in chat, send and pipe. Both are taken as the apps take them (full-width,
// spaces, upper case).
async function target([first, second, third], wantRest) {
  const { parseAddress, normalizeNumber, normalizePin } = await import('../src/core/uri.js')
  const address = parseAddress(first)
  const [number, pin, rest, extra] = address
    ? [address.number, address.pin, second, third]
    : [normalizeNumber(first), normalizePin(second), third, undefined]
  if (!number || !pin || extra !== undefined || (rest !== undefined) !== wantRest) return null
  return { number, pin, rest, relays: address?.relays }
}

// --redact changes what --json prints; the lines for people are not made for logs, so it is
// refused there rather than half done.
function onlyWithJson(opts) {
  if (!opts.redact || opts.json) return false
  process.stdout.write('// --redact goes with --json\n')
  process.exitCode = 1
  return true
}

function usage(text, stream = process.stdout) {
  stream.write(`// usage: ${text}\n`)
  process.exitCode = 1
}

const chat = cmd('chat', 'cmdChat')
program
  .command('chat <address-or-number> [pin]')
  .description('start interactive P2P chat')
  .action(async (to, pin) => {
    const t = await target([to, pin], false)
    if (!t) return usage('chat <address> or chat <number> <pin>')
    await chat(t.number, t.pin)
  })

// All of stdin as text, up to `max` bytes (more is cut: the message is refused as too long then).
async function readStdin(max = 1024 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of process.stdin) {
    if (size < max) chunks.push(chunk)
    size += chunk.length
  }
  return Buffer.concat(chunks).subarray(0, max).toString('utf8')
}

// With --stdin the message is never an argument: stdin is the message, for `send --stdin <address>`
// and `send --stdin <number> <pin>`; with no address given, the first line of stdin is the address
// and the rest is the message. One line break at the end (as `echo` adds) is not part of it.
async function sendArguments([to, second, third], opts, command) {
  if (!opts.stdin) {
    if (to === undefined) command.error("error: missing required argument 'address-or-number'")
    if (second === undefined) command.error("error: missing required argument 'pin-or-message'")
    return [to, second, third]
  }
  if (third !== undefined) return [undefined]
  const text = (await readStdin()).replace(/\r?\n$/, '')
  if (to !== undefined) return second === undefined ? [to, text] : [to, second, text]
  const end = text.indexOf('\n')
  return end === -1 ? [text.trim(), ''] : [text.slice(0, end).trim(), text.slice(end + 1)]
}

const send = cmd('send', 'cmdSend')
program
  .command('send [address-or-number] [pin-or-message] [message]')
  .description('send a single message and exit')
  .option('--json', 'end with one JSON result on stdout (what arrives meanwhile: a JSON line each; the // lines go to stderr)')
  .option('--redact', 'with --json: the address as a short tag, so the output can be kept in logs')
  .option('--stdin', 'read the message from stdin instead of the command line; with no address given, the first line of stdin is the address')
  .addHelpText('after', '\na message that starts with - goes after --:\n  c0x0 send <address> -- "-1 from me"\n\nto keep the message (and the address) out of the command line, which other users of this machine can read:\n  c0x0 send --stdin <address> < message.txt\n  printf \'%s\\n%s\' "$ADDRESS" "$MESSAGE" | c0x0 send --stdin')
  .action(async (first, second, third, opts, command) => {
    if (onlyWithJson(opts)) return
    const [to, ...rest] = await sendArguments([first, second, third], opts, command)
    ;[second, third] = rest
    const t = await target([to, second, third], true)
    if (!t) {
      usage('send <address> <message> or send <number> <pin> <message>', opts.json ? process.stderr : process.stdout)
      // --json always ends with its result, also when what was given is not an address.
      if (opts.json) process.stdout.write(JSON.stringify({ type: 'result', status: 'not_sent', to: null, id: null, woke: false, reason: 'not_an_address', received: 0 }) + '\n')
      return
    }
    await send(t.number, t.pin, t.rest, { relays: t.relays, json: opts.json, redact: opts.redact })
  })

const inbox = cmd('inbox', 'cmdInbox')
program
  .command('inbox')
  .description('show your PINs and your conversations with contacts')
  .option('--json', 'output as JSON')
  .action((opts) => inbox(opts))

const read = cmd('read', 'cmdRead')
program
  .command('read <pin-or-address> [pin]')
  .description('read messages on one of your PINs, or with a contact (address, number + pin, or contact id)')
  .option('--json', 'output as JSON')
  .action((p, second, opts) => read(p, second, opts))

const listen = cmd('listen', 'cmdListen')
program
  .command('listen')
  .description('wait for messages on your PINs and from recent contacts (daemon mode)')
  .option('-p, --pin <pin>', 'listen on a specific PIN only')
  .option('--json', 'one JSON object per message on stdout (the // lines go to stderr)')
  .option('--redact', 'with --json: addresses and your PINs as short tags, so the output can be kept in logs')
  .option('--exec <command>', 'run <command> for each message, with the message as JSON on its stdin')
  .action((opts) => onlyWithJson(opts) || listen(opts))

program
  .command('doctor')
  .description('check whether this network lets 0x0 connect (it needs outbound UDP)')
  .option('--json', 'machine-readable output')
  .action(cmd('doctor', 'cmdDoctor'))

program
  .command('status')
  .description('whether a receiver runs for this home, paused or not, and counts (no network used)')
  .option('--json', 'machine-readable output')
  .action(cmd('status', 'cmdStatus'))

program
  .command('pause <duration>')
  .description('stop receiving for a while (1m up to 24h, e.g. 10m, 1h); listen keeps running')
  .action(cmd('status', 'cmdPause'))

program
  .command('resume')
  .description('receive again now, after c0x0 pause')
  .action(cmd('status', 'cmdResume'))

const pipe = cmd('pipe', 'cmdPipe')
program
  .command('pipe <address-or-number> [pin]')
  .description('stdio mode for agents (JSON stream)')
  .action(async (to, pin) => {
    const t = await target([to, pin], false)
    // stdout of pipe is JSON only: the same event as for an address that is not one, usage on stderr
    if (!t) {
      const { INVALID_ADDRESS } = await import('../src/commands/pipe.js')
      process.stdout.write(JSON.stringify(INVALID_ADDRESS) + '\n')
      return usage('pipe <address> or pipe <number> <pin>', process.stderr)
    }
    await pipe(t.number, t.pin)
  })

const setup = cmd('setup', 'cmdSetup')
program
  .command('setup')
  .description('create your number if needed, issue a PIN, and print your shareable address')
  .option('-l, --label <label>', 'who this contact is for')
  .option('-e, --expires <duration>', 'lifetime from 1h up to 52w (e.g. 24h, 7d, 2w)')
  .option('--once', 'expire after receiving one message')
  .option('--json', 'machine-readable output')
  .action((opts) => setup(opts))

function parsePort(value) {
  const port = Number(value)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new InvalidArgumentError('expected a port number.')
  return port
}

program
  .command('mcp')
  .description('run as an MCP server over stdio (any MCP client), or over HTTP for an AI that runs elsewhere')
  .option('--safe', `Agent Safe Mode: ${SAFE_SUMMARY}; and --owner-approves`)
  .option('--owner-approves', 'only you let someone in (c0x0 devices, approve, web): the AI cannot allow a device, make a public PIN or answer a requester you did not let in. default with --safe (ZX0_OWNER_APPROVES=off turns it off there), and with --http from the next version')
  .option('--http [port]', 'serve an AI that runs elsewhere (cloud, sandbox) from this machine; default port 8790', parsePort)
  .option('--url <https-url>', 'with --http: the public HTTPS address in front of it, to print the full connector URL')
  .option('--new-token', 'with --http: replace the password in the connector URL')
  .action(cmd('mcp', 'cmdMcp'))

program
  .command('relay')
  .description('let a 0x0 on a network without UDP connect through this machine (for yourself or people you know well)')
  .option('--port <port>', 'port on this machine; default 8791', parsePort)
  .option('--url <https-url>', 'the public HTTPS address in front of it, to print the full relay address')
  .option('--new-token', 'replace the password in the relay address')
  .action(cmd('relay', 'cmdRelay'))

const web = cmd('web', 'cmdWeb')
program
  .command('web')
  .description('start browser UI (this machine, 127.0.0.1)')
  .option('-p, --port <port>', 'port number', '3000')
  .option('--no-open', 'do not open browser automatically')
  .option('--lan', 'also for other devices on your home network or your Tailscale network (plain HTTP: trusted networks only). new links: enter, or kill -USR1 <pid>')
  .action((opts) => web({ port: opts.port, noOpen: !opts.open, lan: !!opts.lan }))

// contact subcommands
const contact = program.command('contact').description('manage contacts')

const contactAdd = cmd('contact', 'cmdContactAdd')
contact
  .command('add <address-or-number> [pin]')
  .description('add a contact (address or number+pin)')
  .option('-l, --label <label>', 'label for this contact')
  .action((uriOrNumber, pin, opts) => contactAdd(uriOrNumber, pin, opts))

contact
  .command('list')
  .description('list all contacts')
  .action(cmd('contact', 'cmdContactList'))

contact
  .command('label <id> <label>')
  .description('update contact label')
  .action(cmd('contact', 'cmdContactLabel'))

contact
  .command('remove <id>')
  .description('remove a contact')
  .action(cmd('contact', 'cmdContactRemove'))

program
  .command('qr <pin>')
  .description('show QR code for a PIN (share to let others connect)')
  .action(cmd('qr', 'cmdQr'))

program
  .command('requests')
  .description('show who wrote to your public PINs, and whom you replied to')
  .action(cmd('requests', 'cmdRequests'))

const devices = program
  .command('devices')
  .description('devices and requesters waiting for your decision, on your PINs and the addresses you message')
  .option('--json', 'machine-readable output')
  .action(cmd('devices', 'cmdDevices'))

devices
  .command('allow <key>')
  .description('let a waiting device in (the key as c0x0 devices shows it, 16 characters or all 64)')
  .action(cmd('devices', 'cmdDevicesAllow'))

devices
  .command('deny <key>')
  .description('keep a waiting device out from now on')
  .action(cmd('devices', 'cmdDevicesDeny'))

program
  .command('approve <shortKey> <message>')
  .description('approve a request by replying (they stay on your public PIN; queued if they are not connected)')
  .action(cmd('approve', 'cmdApprove'))

program
  .command('queue')
  .description('show pending offline messages (TTL: 72h)')
  .option('--send', 'try to send them now, then exit')
  .option('--remove <id>', 'take one back (the id `queue` shows), so it is not sent')
  .option('--clear', 'take all of them back')
  .option('--json', 'machine-readable output, without message text or addresses (the // lines go to stderr)')
  .action(cmd('queue', 'cmdQueue'))

program
  .command('backup')
  .description('show your number as 12 words (number only, not a recovery key)')
  .action(cmd('backup', 'cmdBackup'))

const restore = cmd('backup', 'cmdRestore')
program
  .command('restore <words...>')
  .description('set your number from its 12 words or the number itself (PINs, contacts and history are not restored)')
  .option('--force', 'replace a different number already on this device')
  .action((w, opts) => restore(w.join(' '), opts))

// Preview of key-bound v2 routes (docs/adr/0005). Hidden unless ZX0_IDENTITY_V2=on.
if (process.env.ZX0_IDENTITY_V2 === 'on') {
  const route = program.command('route').description('preview: key-bound v2 addresses (ZX0_IDENTITY_V2=on)')
  route
    .command('init')
    .description('create this device\'s root identity (once)')
    .action(cmd('route', 'cmdRouteInit'))
  route
    .command('new')
    .description('open a new v2 address and print its invitation')
    .option('--request', 'reusable request address instead of a direct invite')
    .option('--expires <time>', 'expiry: 24h or 7d')
    .action(cmd('route', 'cmdRouteNew'))
  route
    .command('list')
    .description('list v2 addresses')
    .action(cmd('route', 'cmdRouteList'))
  route
    .command('revoke <index>')
    .description('close a v2 address for good')
    .action(cmd('route', 'cmdRouteRevoke'))
  route
    .command('listen')
    .description('receive on all open v2 addresses')
    .action(cmd('route', 'cmdRouteListen'))
  route
    .command('send <invitation> <message>')
    .description('send a message to a v2 invitation')
    .action(cmd('route', 'cmdRouteSend'))
}

// Failures people can fix themselves get one line and exit 1 instead of a stack trace. Anything
// else is a bug and keeps its stack trace, so it can be reported.
const FS_REASON = {
  EACCES: 'permission denied',
  EPERM: 'permission denied',
  ENOTDIR: 'a file is where a directory should be',
  EISDIR: 'a directory is where a file should be',
  EROFS: 'read-only file system',
  ENOSPC: 'disk full',
  EDQUOT: 'disk quota reached'
}

function knownFailure(error) {
  switch (error?.code) {
    case 'INVALID_LEGACY_IDENTITY':
      return `// ${error.path || 'identity.json'} is damaged. set your number again: c0x0 restore <your number> --force`
    case 'INVALID_IDENTITY_ANCHOR':
      return `// ${error.message.replace(/^invalid identity anchor: /, '')} is damaged. put back a good copy, or move it and human-identity.json away`
    case 'IDENTITY_ANCHOR_BUSY':
      return `// another c0x0 is setting up this home. if none is, delete ${error.message.replace(/^.*: /, '').replace(/\.json$/, '.lock')} and try again`
    case 'ZX0_DAMAGED_FILE':
      // Moving these two away is not harmless, so the line says what they hold.
      if (error.kind === 'peer-secret') {
        return `// ${error.path} is damaged. it holds this device's key: put back a good copy (without it, everyone you talk to sees a new device and has to let it in again)`
      }
      if (error.kind === 'trust') {
        return `// ${error.path} is damaged: nobody can connect until it is fixed. put back a good copy (without it, the next device on each chat is trusted as if new)`
      }
      return `// ${error.path} is damaged${error.changing ? ', so nothing was changed' : ''}. fix it or move it away`
    case 'ZX0_LOCK_BUSY':
      return `// ${error.path.replace(/\.lock$/, '')} is in use by another c0x0 and did not come free. try again`
    case 'ABORT_ERR':
      return '// cancelled'
  }
  if (FS_REASON[error?.code] && error.path) {
    // A temporary or lock file next to the real one says nothing to the reader: name its directory.
    const where = /\.(tmp|lock)$/.test(error.path) ? dirname(error.path) : error.path
    return `// cannot use ${where} (${FS_REASON[error.code]})`
  }
  return null
}

try {
  await program.parseAsync()
} catch (error) {
  const line = knownFailure(error)
  if (!line) throw error
  console.error(line)
  process.exit(error.code === 'ABORT_ERR' ? 130 : 1)
}
