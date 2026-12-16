// Message history of contacts, stored by contact record id instead of by PIN: docs/adr/0012.
// Shared logic, no platform modules: the worklet (Bare) and the CLI (Node) keep identical
// copies, and fs/path/hashPin are injected so Node tests can load it.
//
//   messages/<hash of my PIN>/log.jsonl      history of my own PIN (and, before ADR 0012,
//                                            also of every contact whose PIN has that value)
//   contact-messages/<contact id>/log.jsonl  history of one contact

const NUMBER_RE = /^0x0-\d{3}-\d{4}-\d{4}$/
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/

// Directory name for a contact id. Ids are UUIDs; anything else is encoded, never used as a path.
export function contactDirName(id) {
  const text = String(id)
  return SAFE_ID_RE.test(text) ? text : `~${Buffer.from(text).toString('hex').slice(0, 200)}`
}

export function contactLogFile(pathImpl, baseDir, id) {
  return pathImpl.join(baseDir, 'contact-messages', contactDirName(id), 'log.jsonl')
}

function parse(line) {
  try {
    const value = JSON.parse(line)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

const lineKey = line => {
  const id = parse(line)?.id
  return typeof id === 'string' && id ? `id:${id}` : `line:${line}`
}

const splitLines = text => text.split('\n').filter(line => line.trim())

// Divide one PIN's old log between the contacts with that PIN and, when `ownPin`, my own PIN.
// Returns { contacts: Map<contact id, lines>, rest: lines that stay in the old log }.
export function splitHistory(lines, { contacts, ownPin }) {
  const split = new Map(contacts.map(c => [c.id, []]))
  const rest = []
  for (const line of lines) {
    const record = parse(line)
    if (!record) { rest.push(line); continue }
    let owners
    let stays = false
    if (record.isMine) {
      // Only my own PINs can send files. For text nothing says which chat it was written in,
      // so every candidate keeps it.
      owners = ownPin && record.type === 'file' ? [] : contacts
      stays = ownPin
    } else {
      owners = contacts.filter(c => c.theirNumber === record.from)
      if (!owners.length) {
        // Not a current contact's number: my own PIN's, or someone no longer in the contacts
        // (kept on disk, shown to nobody). Without a number the contacts keep it.
        stays = ownPin || NUMBER_RE.test(record.from)
        if (!stays) owners = contacts
      }
    }
    for (const c of owners) split.get(c.id).push(line)
    if (stays) rest.push(line)
  }
  return { contacts: split, rest }
}

// `wanted` lines from the old log plus whatever `existing` already holds, each record once.
// Returns null when `existing` already has everything.
export function mergeLines(wanted, existing) {
  if (!existing.length) return wanted.length ? wanted : null
  const have = new Set(existing.map(lineKey))
  const missing = wanted.filter(line => !have.has(lineKey(line)))
  if (!missing.length) return null
  const at = line => { const t = parse(line)?.timestamp; return Number.isFinite(t) ? t : 0 }
  return missing.concat(existing).sort((a, b) => at(a) - at(b))
}

// Move history that was stored by PIN to the contacts it belongs to. Runs to the end once
// (history-migration.json), is safe to interrupt anywhere and to run again: a PIN's old log is
// changed only after every contact's copy is in place, and copying again adds nothing twice.
// Throws when something cannot be read or written; the old logs are then still there.
// Returns 'done' (nothing left to do), 'migrated', or 'no-data' (no data directory yet).
export function migrateContactHistory({ fsImpl, pathImpl, baseDir, hashPin, writeFile }) {
  const join = (...parts) => pathImpl.join(baseDir, ...parts)
  const stateFile = join('history-migration.json')

  function readJson(file, fallback) {
    if (!fsImpl.existsSync(file)) return fallback
    return JSON.parse(fsImpl.readFileSync(file, 'utf8'))
  }
  // A list that cannot be read must stop the migration: treating it as empty would give one
  // person's messages to another.
  function readList(name) {
    const list = readJson(join(name), [])
    if (!Array.isArray(list)) throw new Error(`cannot read ${name}`)
    return list
  }
  function write(file, text) {
    const temp = `${file}.tmp`
    if (writeFile) writeFile(temp, text)
    else fsImpl.writeFileSync(temp, text, { mode: 0o600 })
    fsImpl.renameSync(temp, file)
  }
  const toText = lines => lines.join('\n') + '\n'

  if (!fsImpl.existsSync(baseDir)) return 'no-data'
  let state = null
  try { state = readJson(stateFile, null) } catch {} // unreadable: start over, which is safe
  if (state?.schemaVersion !== 1 || !Array.isArray(state.topics)) state = { schemaVersion: 1, done: false, topics: [] }
  if (state.done) return 'done'

  const contacts = readList('contacts.json')
  const pins = readList('pins.json')
  const myNumber = readJson(join('identity.json'), null)?.number
  const ownTopics = new Set(pins.map(p => p?.valueHash).filter(Boolean))

  const byTopic = new Map()
  for (const contact of contacts) {
    if (typeof contact?.id !== 'string' || typeof contact.theirPin !== 'string') continue
    const topic = hashPin(contact.theirPin)
    // Records the CLI makes while listening on my own PIN are not chats of their own.
    if (contact.theirNumber === 'unknown') continue
    if (contact.theirNumber === myNumber && ownTopics.has(topic)) continue
    byTopic.set(topic, [...(byTopic.get(topic) || []), contact])
  }

  for (const [topic, owners] of byTopic) {
    if (state.topics.includes(topic)) continue
    const oldFile = join('messages', topic, 'log.jsonl')
    if (fsImpl.existsSync(oldFile)) {
      const lines = splitLines(fsImpl.readFileSync(oldFile, 'utf8'))
      const { contacts: split, rest } = splitHistory(lines, { contacts: owners, ownPin: ownTopics.has(topic) })
      let moved = false
      for (const [id, wanted] of split) {
        const file = contactLogFile(pathImpl, baseDir, id)
        const exists = fsImpl.existsSync(file)
        const merged = mergeLines(wanted, exists ? splitLines(fsImpl.readFileSync(file, 'utf8')) : [])
        if (!merged) continue
        fsImpl.mkdirSync(pathImpl.dirname(file), { recursive: true, mode: 0o700 })
        if (split.size === 1 && !rest.length && !exists) {
          fsImpl.renameSync(oldFile, file)
          moved = true
        } else {
          write(file, toText(merged))
        }
      }
      if (!moved) {
        if (!rest.length) fsImpl.unlinkSync(oldFile)
        else if (rest.length < lines.length) write(oldFile, toText(rest))
      }
      if (!rest.length) {
        // Only an empty directory goes: request threads of a public PIN stay.
        try { fsImpl.rmdirSync(join('messages', topic)) } catch {}
      }
    }
    state.topics.push(topic)
    write(stateFile, JSON.stringify(state) + '\n')
  }
  write(stateFile, JSON.stringify({ schemaVersion: 1, done: true, topics: [] }) + '\n')
  return 'migrated'
}
