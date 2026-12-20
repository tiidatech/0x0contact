import * as peerSecret from './peer-secret.js'
import * as trustStore from './trust.js'

// Checked when a command that connects starts (send, listen, chat, pipe, approve, queue --send,
// mcp, web), before it says anything else: a damaged peer-secret.json used to end it with a stack
// trace halfway, and a damaged trust.json made everyone look offline without a word. Throws
// ZX0_DAMAGED_FILE, which bin/c0x0.js prints as one line (exit 1).
export function checkConnectFiles() {
  peerSecret.load()
  trustStore.assertReadable()
}
