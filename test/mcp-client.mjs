// Spawns `c0x0 mcp` with its own isolated HOME and connects the official MCP client to it.

import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js'

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/c0x0.js')

// Pass an existing `home` to restart an agent with the same identity; `args` and `env` add to the command.
// `onElicit(params)`: the client can show its user a question from the server (MCP elicitation),
// and answers it with what this returns. `stderr: 'pipe'` keeps what the server says there in
// `agent.stderr()`.
export async function startAgent(name, { home = fs.mkdtempSync(path.join(os.tmpdir(), `0x0-mcp-${name}-`)), args = [], env = {}, cli = CLI, onElicit = null, stderr = 'ignore' } = {}) {
  const client = new Client({ name, version: '0.0.0' }, onElicit ? { capabilities: { elicitation: {} } } : undefined)
  if (onElicit) client.setRequestHandler(ElicitRequestSchema, request => onElicit(request.params))
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, 'mcp', ...args],
    env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, ZX0_WEB_CHAT: process.env.ZX0_WEB_CHAT ?? 'off', ...env },
    stderr
  })
  let said = ''
  if (stderr === 'pipe') transport.stderr?.on('data', d => { said += d })
  await client.connect(transport)

  // Tool errors come back as { error }, results as parsed JSON.
  async function call(tool, args = {}) {
    const result = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: 180_000 })
    const text = result.content[0].text
    return result.isError ? { error: text } : JSON.parse(text)
  }

  async function stop({ keepHome = false } = {}) {
    await client.close()
    if (!keepHome) fs.rmSync(home, { recursive: true, force: true })
  }

  return { client, home, call, stop, stderr: () => said }
}
