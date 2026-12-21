/**
 * The trust store (and the list of stored message ids) changed by several processes of one home
 * at the very same moment: separate node processes, released together from a barrier, each
 * changing trust.json. No network; a temporary home.
 */

import assert from 'assert'
import { spawn } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'

const SELF = fileURLToPath(import.meta.url)
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// ── worker: one process of the home ──────────────────────────────────────────
// argv: worker <barrier dir> <name> <JSON list of rounds, each { op, args }>.
// Per round: say ready, spin until released, do the change, write down what it returned.
if (process.argv[2] === 'worker') {
  const [, , , dir, name, plan] = process.argv
  const trust = await import('../src/storage/trust.js')
  const seen = await import('../src/storage/seen-legacy.js')
  const ops = {
    check: (...args) => trust.check(...args),
    decide: (...args) => trust.decide(...args),
    forget: (...args) => trust.forget(...args),
    set: (...args) => trust.set(...args),
    setPinned: (...args) => trust.setPinned(...args),
    seenAdd: (...args) => seen.add(...args),
    seenDrop: (...args) => seen.dropPrefix(...args),
  }
  for (const [round, { op, args }] of JSON.parse(plan).entries()) {
    fs.writeFileSync(path.join(dir, `ready-${round}-${name}`), '')
    while (!fs.existsSync(path.join(dir, `go-${round}`))) {} // spin: start as close together as possible
    let result
    try { result = { value: ops[op](...args) ?? null } } catch (error) { result = { error: error.code || error.message } }
    // Written whole, then renamed into place: the parent starts reading as soon as the file exists.
    const done = path.join(dir, `done-${round}-${name}`)
    fs.writeFileSync(`${done}.tmp`, JSON.stringify(result))
    fs.renameSync(`${done}.tmp`, done)
  }
  process.exit(0)
}

// ── parent ───────────────────────────────────────────────────────────────────
const ROUNDS = Number(process.env.ZX0_RACE_ROUNDS || 25)
const root = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-trust-race-'))
const home = path.join(root, 'home')
fs.mkdirSync(home, { recursive: true })
const trustFile = path.join(home, 'trust.json')
const readTrust = () => JSON.parse(fs.readFileSync(trustFile, 'utf8'))
const KEYS = ['aa', 'bb', 'cc', 'dd'].map(k => k.repeat(32))

// Runs `workers` (name → list of rounds) as separate processes and releases each round together.
// Returns name → list of results. `before(round)` runs once all are ready, just before they are released.
async function race(workers, { before = () => {}, after = () => {} } = {}) {
  const dir = fs.mkdtempSync(path.join(root, 'barrier-'))
  const names = Object.keys(workers)
  const rounds = workers[names[0]].length
  const exits = names.map(name => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SELF, 'worker', dir, name, JSON.stringify(workers[name])], {
      env: { ...process.env, ZX0_HOME: home, HOME: root, USERPROFILE: root },
      stdio: ['ignore', 'ignore', 'inherit'],
    })
    child.on('exit', code => code === 0 ? resolve() : reject(new Error(`worker ${name} exited ${code}`)))
  }))
  const results = Object.fromEntries(names.map(name => [name, []]))
  const waitFor = async files => {
    const until = Date.now() + 30_000
    while (!files.every(file => fs.existsSync(file))) {
      if (Date.now() > until) throw new Error(`timed out waiting for ${files.join(', ')}`)
      await sleep(2)
    }
  }
  for (let round = 0; round < rounds; round++) {
    await waitFor(names.map(name => path.join(dir, `ready-${round}-${name}`)))
    before(round)
    fs.writeFileSync(path.join(dir, `go-${round}`), '')
    const done = names.map(name => path.join(dir, `done-${round}-${name}`))
    await waitFor(done)
    for (const [i, name] of names.entries()) results[name].push(JSON.parse(fs.readFileSync(done[i], 'utf8')))
    after(round)
  }
  await Promise.all(exits)
  return results
}

let passed = 0
let failed = 0
async function test(name, fn) {
  try { await fn(); console.log(`  ✓ ${name}`); passed++ } catch (e) { console.log(`  ✗ ${name}\n    ${e.message}`); failed++ }
}

const rounds = make => Array.from({ length: ROUNDS }, (_, round) => make(round))

console.log(`\nTrust store across processes (${ROUNDS} rounds each)`)

await test('four processes meet a new channel at once with different devices: only one is let in, and it is the one kept', async () => {
  const workers = Object.fromEntries(KEYS.map((key, i) => [`p${i}`, rounds(round => ({ op: 'check', args: [`first-${round}`, key, 'allowed'] }))]))
  const results = await race(workers)
  const records = readTrust()
  for (let round = 0; round < ROUNDS; round++) {
    const allowed = KEYS.filter((_, i) => results[`p${i}`][round].value?.consent === 'allowed')
    assert.strictEqual(allowed.length, 1, `round ${round}: ${allowed.length} devices let in`)
    assert.strictEqual(records[`first-${round}`].key, allowed[0], `round ${round}: another device was kept`)
    const waiting = []
    for (const [i] of KEYS.entries()) {
      const result = results[`p${i}`][round]
      assert.ok(!result.error, `round ${round}: ${result.error}`)
      // Turned away: one of them waits, and the others find that place taken (`held`, trust.js).
      if (KEYS[i] !== allowed[0]) {
        const { held, ...rest } = result.value
        assert.deepStrictEqual(rest, { consent: 'unknown', keyChanged: true })
        if (!held) waiting.push(KEYS[i])
      }
    }
    assert.deepStrictEqual(waiting, [records[`first-${round}`].rejected.key], `round ${round}: exactly one waits, and it is the one kept`)
  }
})

await test('two channels changed at once: both records are kept', async () => {
  const results = await race({
    a: rounds(round => ({ op: 'check', args: [`left-${round}`, KEYS[0], 'allowed'] })),
    b: rounds(round => ({ op: 'set', args: [`right-${round}:${KEYS[1]}`, KEYS[1], 'allowed'] })),
  })
  const records = readTrust()
  for (let round = 0; round < ROUNDS; round++) {
    assert.strictEqual(results.a[round].value.consent, 'allowed')
    assert.strictEqual(records[`left-${round}`]?.key, KEYS[0], `round ${round}: left record lost`)
    assert.strictEqual(records[`right-${round}:${KEYS[1]}`]?.consent, 'allowed', `round ${round}: right record lost`)
  }
})

await test('a forgotten channel stays forgotten and a decision stays made while other channels change', async () => {
  // Before each round: "gone" has a known device, "decided" has one and another waiting.
  const before = round => {
    const records = fs.existsSync(trustFile) ? readTrust() : {}
    records[`gone-${round}`] = { key: KEYS[0], consent: 'allowed', pinnedAt: 1 }
    records[`decided-${round}`] = { key: KEYS[0], consent: 'allowed', pinnedAt: 1, rejected: { key: KEYS[1], at: 1 } }
    fs.writeFileSync(trustFile, JSON.stringify(records))
  }
  const results = await race({
    forget: rounds(round => ({ op: 'forget', args: [`gone-${round}`] })),
    decide: rounds(round => ({ op: 'decide', args: [`decided-${round}`, KEYS[1], 'denied'] })),
    set: rounds(round => ({ op: 'set', args: [`other-${round}:${KEYS[2]}`, KEYS[2], 'allowed'] })),
    check: rounds(round => ({ op: 'check', args: [`fresh-${round}`, KEYS[3], 'allowed'] })),
  }, { before })
  const records = readTrust()
  for (let round = 0; round < ROUNDS; round++) {
    for (const name of ['forget', 'decide', 'set', 'check']) assert.ok(!results[name][round].error, `${name}: ${results[name][round].error}`)
    assert.strictEqual(results.decide[round].value, true)
    assert.ok(!(`gone-${round}` in records), `round ${round}: a forgotten channel came back`)
    assert.deepStrictEqual(records[`decided-${round}`].denied, [KEYS[1]], `round ${round}: the decision was lost`)
    assert.ok(!records[`decided-${round}`].rejected, `round ${round}: the decided device waits again`)
    assert.strictEqual(records[`other-${round}:${KEYS[2]}`]?.consent, 'allowed')
    assert.strictEqual(records[`fresh-${round}`]?.key, KEYS[3])
  }
})

await test('a new device let in while the old one is denied: the old decision cannot undo the new one', async () => {
  const before = round => {
    const records = readTrust()
    records[`swap-${round}`] = { key: KEYS[0], consent: 'allowed', pinnedAt: 1, rejected: { key: KEYS[1], at: 1 } }
    fs.writeFileSync(trustFile, JSON.stringify(records))
  }
  const results = await race({
    allow: rounds(round => ({ op: 'decide', args: [`swap-${round}`, KEYS[1], 'allowed'] })),
    deny: rounds(round => ({ op: 'setPinned', args: [`swap-${round}`, KEYS[0], 'denied'] })),
  }, { before })
  const records = readTrust()
  for (let round = 0; round < ROUNDS; round++) {
    const record = records[`swap-${round}`]
    assert.strictEqual(results.allow[round].value, true)
    assert.strictEqual(record.key, KEYS[1], `round ${round}: the new device was undone`)
    assert.strictEqual(record.consent, 'allowed', `round ${round}: the new device was denied by a decision about the old one`)
    // Whichever went first, the old device is out: denied before the swap, or just replaced.
    if (results.deny[round].value) assert.deepStrictEqual(record.denied, [KEYS[0]])
  }
})

await test('message ids stored by two processes at once are all remembered', async () => {
  await race({
    a: rounds(round => ({ op: 'seenAdd', args: ['chan', `a-${round}`] })),
    b: rounds(round => ({ op: 'seenAdd', args: ['chan', `b-${round}`] })),
  })
  const ids = JSON.parse(fs.readFileSync(path.join(home, 'seen-legacy.json'), 'utf8')).channels.chan
  for (let round = 0; round < ROUNDS; round++) {
    assert.ok(ids.includes(`a-${round}`) && ids.includes(`b-${round}`), `round ${round}: an id was lost`)
  }
})

await test('a damaged trust file lets nobody in, in any process, and stays as it was', async () => {
  fs.writeFileSync(trustFile, '{not json')
  const results = await race({
    a: [{ op: 'check', args: ['damaged', KEYS[0], 'allowed'] }],
    b: [{ op: 'check', args: ['damaged', KEYS[1], 'allowed'] }],
  })
  for (const name of ['a', 'b']) assert.strictEqual(results[name][0].error, 'ZX0_DAMAGED_FILE')
  assert.strictEqual(fs.readFileSync(trustFile, 'utf8'), '{not json')
})

fs.rmSync(root, { recursive: true, force: true })
console.log(`\nTrust store across processes: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
