// listen --exec: the `id` a command gets is the message's own on its channel. Two senders (other
// PINs, other contacts, other devices) that happen to use the same frame id are two messages:
// both commands run, and one leaving the journal leaves the other there. The same message
// received again keeps its id. Entries written by 1.9.5 (the sender's id as it came) still run
// once. Direct calls only: no network, a temp home.
import assert from 'assert'
import fs from 'fs'
import os from 'os'
import path from 'path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-exec-ids-'))
process.env.ZX0_HOME = home // storage reads it once, when first imported
const journal = await import('../src/storage/exec-pending.js')
const { createReporter, pinMessageEvent, contactEventOf, receivedEvent } = await import('../src/commands/listen-report.js')
const file = path.join(home, 'exec-pending.jsonl')

const KEY_A = 'a'.repeat(64)
const KEY_B = 'b'.repeat(64)
const SAME = 'same-frame-id-0001'
const pinA = { value: '1111', label: '', type: 'normal' }
const pinB = { value: '2222', label: '', type: 'normal' }
const contact = (n, pin) => ({ theirNumber: `0x0-111-2222-333${n}`, theirPin: pin, label: '' })
const received = (key, id, content = 'hi') => ({ event: 'contact.message.received', peer: { key }, data: { content, timestamp: Date.now(), ...(id ? { messageId: id } : {}) } })

let count = 0
async function test(name, fn) {
  fs.rmSync(file, { force: true })
  await fn()
  count++
  console.log(`  ✓ ${name}`)
}

try {
  await test('the same frame id on two PINs, two devices, two contacts: other ids, each kept and removed alone', () => {
    const events = [
      pinMessageEvent({ pin: pinA, msg: { type: 'message', id: SAME, content: 'a' }, pubKeyHex: KEY_A }),
      pinMessageEvent({ pin: pinB, msg: { type: 'message', id: SAME, content: 'b' }, pubKeyHex: KEY_A }),
      pinMessageEvent({ pin: pinA, msg: { type: 'message', id: SAME, content: 'c' }, pubKeyHex: KEY_B }),
      contactEventOf(received(KEY_A, SAME, 'd'), contact(1, 'abcdabcdabcdabcd')),
      contactEventOf(received(KEY_A, SAME, 'e'), contact(2, 'abcdabcdabcdabcd'))
    ]
    assert.equal(new Set(events.map(e => e.id)).size, events.length, 'one id per message')
    for (const e of events) {
      assert.equal(e.sender_id, SAME, 'the sender\'s own id is kept as it came')
      assert.match(e.id, /^[0-9a-f]{32}$/)
      assert.equal(journal.add(e), true, `kept: ${e.content}`)
    }
    journal.remove(events[0].id)
    assert.deepStrictEqual(journal.list().map(x => x.event.content), ['b', 'c', 'd', 'e'], 'only that one left')
  })

  await test('the same message again (a resend, or chat/pipe/send and listen) has the same id: kept once', () => {
    const msg = { type: 'message', id: SAME, content: 'x' }
    const first = pinMessageEvent({ pin: pinA, msg, pubKeyHex: KEY_A })
    const again = receivedEvent({ localPin: pinA, address: 'x/y', msg, pubKeyHex: KEY_A })
    assert.equal(first.id, again.id)
    const c = contact(1, 'abcdabcdabcdabcd')
    const viaEngine = contactEventOf(received(KEY_A, SAME), c)
    const viaChat = receivedEvent({ address: `${c.theirNumber}/${c.theirPin}`, msg: { type: 'message', id: SAME, content: 'hi' }, pubKeyHex: KEY_A })
    assert.equal(viaEngine.id, viaChat.id, 'send/queue (engine) and chat/pipe agree')
    assert.equal(journal.add(first), true)
    assert.equal(journal.add(again), false)
  })

  await test('without a frame id (older senders): a fresh id each time, no sender_id, never taken for another', () => {
    const msg = { type: 'message', content: 'old' }
    const a = pinMessageEvent({ pin: pinA, msg, pubKeyHex: KEY_A })
    const b = pinMessageEvent({ pin: pinA, msg, pubKeyHex: KEY_A })
    assert.notEqual(a.id, b.id)
    assert.ok(!('sender_id' in a))
    const c = contactEventOf(received(KEY_A, null), contact(1, 'abcdabcdabcdabcd'))
    assert.ok(!('sender_id' in c) && c.id)
  })

  await test('--exec runs for both; each leaves the journal after its own run', async () => {
    const out = path.join(home, 'hook.out')
    const report = createReporter({ exec: `cat >> '${out}'`, log: () => {}, warn: () => {}, journal })
    report({ line: '', event: pinMessageEvent({ pin: pinA, msg: { type: 'message', id: SAME, content: 'one' }, pubKeyHex: KEY_A }) })
    report({ line: '', event: pinMessageEvent({ pin: pinB, msg: { type: 'message', id: SAME, content: 'two' }, pubKeyHex: KEY_B }) })
    await report.drain(10_000)
    const ran = fs.readFileSync(out, 'utf8').trim().split('\n').map(l => JSON.parse(l).content)
    assert.deepStrictEqual(ran, ['one', 'two'])
    assert.deepStrictEqual(journal.list(), [])
  })

  await test('entries written by 1.9.5 (the sender\'s id as the key) run once, then leave', async () => {
    const out = path.join(home, 'hook-old.out')
    fs.rmSync(out, { force: true })
    const old = { id: SAME, type: 'message', via: 'pin', pin: '1111', pin_label: '', content: 'from 1.9.5', received_at: new Date().toISOString() }
    fs.writeFileSync(file, JSON.stringify({ id: SAME, at: Date.now(), event: old }) + '\n')
    // a new message with the same sender id is kept beside it
    assert.equal(journal.add(pinMessageEvent({ pin: pinA, msg: { type: 'message', id: SAME, content: 'new' }, pubKeyHex: KEY_A })), true)
    const report = createReporter({ exec: `cat >> '${out}'`, log: () => {}, warn: () => {}, journal })
    assert.equal(report.runPending(), 2)
    await report.drain(10_000)
    const ran = fs.readFileSync(out, 'utf8').trim().split('\n').map(l => JSON.parse(l))
    assert.deepStrictEqual(ran.map(e => e.content), ['from 1.9.5', 'new'])
    assert.equal(ran[0].id, SAME, 'an old entry keeps the id it was written with')
    assert.deepStrictEqual(journal.list(), [])
  })

  console.log(`\n${count} exec id tests passed`)
} finally {
  fs.rmSync(home, { recursive: true, force: true })
}
