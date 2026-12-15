import assert from 'assert'
import fs from 'fs'
import os from 'os'
import path from 'path'

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-notification-security-'))
process.env.HOME = tmpHome
process.env.USERPROFILE = tmpHome
process.env.APPDATA = tmpHome
process.env.ZX0_NOTIFY = 'on'

const capability = await import('../src/core/notification-capability.js')
const notificationClient = await import('../src/core/notification-client.js')
const identityStore = await import('../src/storage/identity.js')
const pinsStore = await import('../src/storage/pins.js')
const notificationStore = await import('../src/storage/notification.js')

let passed = 0
let failed = 0

async function test(name, fn) {
  try {
    await fn()
    console.log(`  ✓ ${name}`)
    passed++
  } catch (error) {
    console.log(`  ✗ ${name}`)
    console.log(`    ${error.message}`)
    failed++
  }
}

console.log('\n── Notification security')

await test('capabilities — channel and owner tokens are scoped 32-byte values', () => {
  const ownerKey = capability.createNotificationOwnerKey()
  const channel = capability.notificationChannelId('0x0-123-4567-8901', 'a1b2c3')
  const otherChannel = capability.notificationChannelId('0x0-123-4567-8901', 'd4e5f6')
  assert.match(ownerKey, /^[0-9a-f]{64}$/)
  assert.match(channel, /^[0-9a-f]{64}$/)
  assert.notStrictEqual(channel, otherChannel)
  assert.notStrictEqual(
    capability.notificationOwnerToken(ownerKey, channel),
    capability.notificationOwnerToken(ownerKey, otherChannel)
  )
})

identityStore.save({ number: '0x0-123-4567-8901', createdAt: Date.now() })
const pin = pinsStore.create({ value: 'a1b2c3', type: 'direct' })
notificationStore.setPushToken('device-push-token', 'android')

await test('registration — sends opaque channel capability without number or PIN', async () => {
  const requests = []
  const fakeFetch = async (url, options) => {
    requests.push({ url, options, body: JSON.parse(options.body) })
    return Response.json({ ok: true, accepted: true })
  }

  await notificationClient.syncNotificationRegistrations(fakeFetch)
  assert.strictEqual(requests.length, 1)
  assert.strictEqual(requests[0].options.method, 'POST')
  assert.strictEqual(requests[0].body.version, 2)
  assert.match(requests[0].body.channelId, /^[0-9a-f]{64}$/)
  assert.match(requests[0].body.ownerToken, /^[0-9a-f]{64}$/)
  assert.doesNotMatch(requests[0].options.body, /0x0-123-4567-8901|a1b2c3/)

  const state = notificationStore.load()
  assert.deepStrictEqual(state.channels, [requests[0].body.channelId])
})

await test('notification — sends only the pairwise channel capability', async () => {
  let captured
  const fakeFetch = async (_url, options) => {
    captured = options.body
    return Response.json({ ok: true, accepted: true })
  }
  const sent = await notificationClient.notifyRecipient('0x0-123-4567-8901', pin.value, fakeFetch)
  assert.strictEqual(sent, true)
  assert.doesNotMatch(captured, /0x0-123-4567-8901|a1b2c3/)
  assert.deepStrictEqual(Object.keys(JSON.parse(captured)).sort(), ['channelId', 'version'])
})

await test('disable — unregisters owned channels and keeps no active mapping', async () => {
  notificationStore.disable()
  const requests = []
  const fakeFetch = async (_url, options) => {
    requests.push({ method: options.method, body: JSON.parse(options.body) })
    return Response.json({ ok: true, accepted: true })
  }
  await notificationClient.syncNotificationRegistrations(fakeFetch)
  assert.strictEqual(requests.length, 1)
  assert.strictEqual(requests[0].method, 'DELETE')
  assert.match(requests[0].body.ownerToken, /^[0-9a-f]{64}$/)
  assert.deepStrictEqual(notificationStore.load().channels, [])
})

await test('expiry — removes a channel while the process stays running', async () => {
  notificationStore.setPushToken('device-push-token', 'android')
  const expiring = pinsStore.create({
    value: 'd4e5f6',
    type: 'direct',
    expiresAt: Date.now() + 80
  })
  const requests = []
  const fakeFetch = async (_url, options) => {
    requests.push({ method: options.method, body: JSON.parse(options.body) })
    return Response.json({ ok: true, accepted: true })
  }

  await notificationClient.syncNotificationRegistrations(fakeFetch)
  await new Promise(resolve => setTimeout(resolve, 250))

  const expiredChannel = capability.notificationChannelId('0x0-123-4567-8901', expiring.value)
  assert.ok(requests.some(item => item.method === 'DELETE' && item.body.channelId === expiredChannel))
  assert.ok(!notificationStore.load().channels.includes(expiredChannel))
})

fs.rmSync(tmpHome, { recursive: true, force: true })
console.log(`\nNotification security: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)

// Off by default: nothing is sent to the notification service.
{
  delete process.env.ZX0_NOTIFY
  let calls = 0
  const sent = await notificationClient.notifyRecipient('0x0-123-4567-8901', 'a1b2c3', async () => { calls++; return { ok: true } })
  assert.equal(sent, false)
  assert.equal(calls, 0)
  console.log('  ✓ the notification service is not contacted unless ZX0_NOTIFY=on')
}

// With notifications off, registrations left by an earlier opt-in are still deleted.
{
  delete process.env.ZX0_NOTIFY
  identityStore.save({ number: '0x0-123-4567-8901', createdAt: Date.now() })
  notificationStore.setPushToken('old-token', 'android') // state left by an earlier opt-in
  notificationStore.setChannels(['c'.repeat(64)])
  const calls = []
  await notificationClient.syncNotificationRegistrations(async (url, init) => { calls.push(init.method); return { ok: true, json: async () => ({ accepted: true }) } })
  assert.deepEqual(calls, ['DELETE'])
  console.log('  ✓ with notifications off, old registrations are deleted and nothing new is registered')
}
