// What a running command shows as its command line (`ps`, `pgrep -f`, `pkill -f`): its name, the
// flags listed here (they say how it runs, never to whom or what) and --home, which is no secret.
// So `pgrep -f "[c]0x0 listen"` and `pkill -f "c0x0 mcp --http"` still find what runs. Everything
// else is dropped: what follows the command's name without a flag (a number, a PIN, a message),
// and every other flag with its value. A new flag is hidden until it is added here.
const SHOWN_FLAGS = new Set(['--http', '--lan', '--safe', '--owner-approves', '--stdin', '--json', '--redact', '--no-open', '--new-token'])
// Shown with their value, when that is a port number and nothing else.
const SHOWN_PORT_FLAGS = new Set(['--http', '--port'])
const isPort = value => (typeof value === 'number' || typeof value === 'string') && /^\d{1,5}$/.test(String(value))

// The flags given on the command line that may be shown, in the order they were typed.
function shownFlags(command, argv) {
  const found = []
  for (const option of command.options) {
    const { long } = option
    if (!SHOWN_FLAGS.has(long) && !SHOWN_PORT_FLAGS.has(long)) continue
    const name = option.attributeName()
    if (command.getOptionValueSource(name) !== 'cli') continue
    const withValue = SHOWN_PORT_FLAGS.has(long) && isPort(command.getOptionValue(name))
    if (!withValue && !SHOWN_FLAGS.has(long)) continue
    const at = argv.findIndex(arg => arg === long || arg.startsWith(`${long}=`) || (option.short && arg.startsWith(option.short)))
    found.push({ at: at === -1 ? argv.length : at, text: withValue ? `${long} ${command.getOptionValue(name)}` : long })
  }
  return found.sort((x, y) => x.at - y.at).map(flag => flag.text)
}

// `command`: the commander command that runs (its parents up to the program give the name).
export function processTitle(command, { home, argv = process.argv.slice(2) } = {}) {
  const names = []
  for (let c = command; c?.parent; c = c.parent) names.unshift(c.name())
  return ['c0x0', ...names, ...shownFlags(command, argv), ...(home ? ['--home', home] : [])].join(' ')
}
