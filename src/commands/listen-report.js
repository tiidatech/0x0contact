import { spawn } from 'child_process'

// How `c0x0 listen` hands on each message it receives:
// - to people: one line, as before
// - --json: one JSON object per line on stdout (the // lines go to stderr)
// - --exec "<command>": the command runs once per message, through the shell, with the same JSON
//   object on its stdin and ZX0_EVENT=message in its environment. The message is never put in the
//   command line, so nothing in it can change what runs. One at a time, in order; a command that
//   takes longer than EXEC_TIMEOUT_MS is stopped, and its exit code or output change nothing here.
export const EXEC_TIMEOUT_MS = 60_000

export function createReporter({ json = false, exec = null, log = line => console.log(line), warn = line => process.stderr.write(line + '\n') } = {}) {
  const command = typeof exec === 'string' && exec.trim() ? exec : null
  let chain = Promise.resolve()

  function run(event) {
    return new Promise((resolve) => {
      let child
      try {
        child = spawn(command, {
          shell: true,
          // with --json, what the command prints goes to stderr: stdout stays one JSON object a line
          stdio: ['pipe', json ? 2 : 'inherit', 'inherit'],
          env: { ...process.env, ZX0_EVENT: 'message' }
        })
      } catch {
        warn('// --exec could not start')
        return resolve()
      }
      const timer = setTimeout(() => child.kill('SIGKILL'), EXEC_TIMEOUT_MS)
      timer.unref?.()
      child.on('error', () => { clearTimeout(timer); warn('// --exec could not start'); resolve() })
      child.on('close', (code) => {
        clearTimeout(timer)
        if (code) warn(`// --exec exited with ${code}`)
        resolve()
      })
      child.stdin.on('error', () => {})
      child.stdin.end(JSON.stringify(event) + '\n')
    })
  }

  return function report({ line, event }) {
    if (json) process.stdout.write(JSON.stringify(event) + '\n')
    else log(line)
    if (command) chain = chain.then(() => run(event))
  }
}
