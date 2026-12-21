import fs from 'fs'
import { DATA_DIR, dataPath, ensurePrivateDir } from './home.js'

// A data folder that an agent started from nothing is the agent's own, and marked so with an empty
// file: `c0x0 setup` that made the number (the way an agent starts, SKILL.md), or `c0x0 mcp` on a
// folder with nothing in it. `c0x0 mcp` without --safe warns on a folder that holds PINs or chats
// and has no mark: most likely a person's own (commands/mcp.js). Making the file by hand ends that.
export const AGENT_HOME_MARK = 'agent-home'

export const isAgentHome = () => fs.existsSync(dataPath(AGENT_HOME_MARK))

export function markAgentHome() {
  try {
    ensurePrivateDir(DATA_DIR)
    fs.writeFileSync(dataPath(AGENT_HOME_MARK), '', { mode: 0o600, flag: 'a' })
  } catch {} // a folder that cannot be written says so elsewhere
}
