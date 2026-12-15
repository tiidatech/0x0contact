// ADR 0005: key derivation, key-bound routes, invitations and the root phrase.
// The vectors were cross-checked once against Python's hashlib BLAKE2b and the
// `cryptography` Ed25519 implementation; mobile/android/worklet/test/identity-v2.mjs
// checks the worklet copy against the same file.
import assert from 'assert'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFileSync } from 'child_process'
import { fileURLToPath } from 'url'
import * as v from '../src/core/identity-v2.js'
import { rootSecretToPhrase, phraseToRootSecret } from '../src/core/root-phrase.js'
import { resolveFeatureFlags } from '../src/core/feature-flags.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const vectors = JSON.parse(fs.readFileSync(path.join(here, 'fixtures/identity-v2-vectors.json'), 'utf8'))
const root = Buffer.from(vectors.rootSecret, 'hex')
const hex = b => b.toString('hex')

let passed = 0
function test(name, fn) {
  try {
    fn()
    passed++
  } catch (error) {
    console.error(`FAIL ${name}`)
    throw error
  }
}

test('vectors: root, notify, routes, contacts', () => {
  assert.equal(hex(v.rootKeyPair(root).publicKey), vectors.rootPublicKey)
  assert.equal(hex(v.notifyKeyPair(root).publicKey), vectors.notifyPublicKey)
  for (const r of vectors.routes) {
    assert.equal(hex(v.routeSeed(root, r.index)), r.seed)
    assert.equal(hex(v.routeKeyPair(root, r.index).publicKey), r.publicKey)
    assert.equal(hex(v.routeTopic(Buffer.from(r.publicKey, 'hex'))), r.topic)
  }
  for (const c of vectors.contacts) assert.equal(hex(v.contactKeyPair(root, c.index).publicKey), c.publicKey)
})

test('vectors: invitations are deterministic and parse back', () => {
  const route0 = v.routeKeyPair(root, 0)
  for (const inv of vectors.invitations) {
    assert.equal(v.buildInvitation(route0, { kind: inv.kind, exp: inv.exp }), inv.text)
    const parsed = v.parseInvitation(inv.text, { now: 1_800_000_000 })
    assert.ok(parsed)
    assert.equal(hex(parsed.publicKey), vectors.routes[0].publicKey)
    assert.equal(parsed.kind, inv.kind)
    assert.equal(parsed.exp, inv.exp)
  }
})

test('purposes and indexes give independent keys', () => {
  const keys = [
    v.rootKeyPair(root), v.notifyKeyPair(root),
    v.routeKeyPair(root, 0), v.routeKeyPair(root, 1),
    v.contactKeyPair(root, 0), v.contactKeyPair(root, 1),
  ].map(k => hex(k.publicKey))
  assert.equal(new Set(keys).size, keys.length)
})

test('derivation rejects bad input', () => {
  assert.throws(() => v.routeSeed(Buffer.alloc(31), 0), TypeError)
  assert.throws(() => v.routeSeed(root, -1), RangeError)
  assert.throws(() => v.routeSeed(root, 1.5), RangeError)
  assert.throws(() => v.routeSeed(root, 2 ** 53), RangeError)
  assert.throws(() => v.routeTopic(Buffer.alloc(31)), TypeError)
})

test('generateRootSecret is 32 random bytes', () => {
  const a = v.generateRootSecret()
  const b = v.generateRootSecret()
  assert.equal(a.length, 32)
  assert.notDeepEqual(a, b)
})

test('isRouteKey accepts only the exact route key', () => {
  const route = v.routeKeyPair(root, 0).publicKey
  assert.equal(v.isRouteKey(Buffer.from(route), route), true)
  assert.equal(v.isRouteKey(v.routeKeyPair(root, 1).publicKey, route), false)
  assert.equal(v.isRouteKey(route.subarray(0, 31), route), false)
  assert.equal(v.isRouteKey(null, route), false)
})

test('base32 matches RFC 4648 section 10 (lowercase, no padding)', () => {
  const cases = [['', ''], ['f', 'my'], ['fo', 'mzxq'], ['foo', 'mzxw6'], ['foob', 'mzxw6yq'], ['fooba', 'mzxw6ytb'], ['foobar', 'mzxw6ytboi']]
  for (const [plain, encoded] of cases) {
    assert.equal(v.base32Encode(Buffer.from(plain)), encoded)
    assert.equal(v.base32Decode(encoded).toString(), plain)
    assert.equal(v.base32Decode(encoded.toUpperCase()).toString(), plain)
  }
  assert.equal(v.base32Decode('mzxw6yr'), null) // non-zero padding bits: not canonical
  assert.equal(v.base32Decode('m'), null) // leftover of 5 bits cannot be a byte
  assert.equal(v.base32Decode('mzx1'), null)
})

test('invitations: tampering, expiry and malformed input fail closed', () => {
  const route0 = v.routeKeyPair(root, 0)
  const direct = vectors.invitations[0].text
  const request = vectors.invitations[1].text
  const now = 1_800_000_000

  assert.ok(v.parseInvitation(direct.toUpperCase(), { now }), 'uppercase form for QR codes')
  assert.equal(v.parseInvitation(direct.replace('kind=direct', 'kind=request'), { now }), null)
  assert.equal(v.parseInvitation(request.replace('exp=4102444800', 'exp=4102444801'), { now }), null)
  assert.equal(v.parseInvitation(request.replace(/&exp=\d+/, ''), { now }), null)
  assert.equal(v.parseInvitation(request, { now: 4102444800 }), null, 'expired at exp')

  const other = v.base32Encode(v.routeKeyPair(root, 1).publicKey)
  assert.equal(v.parseInvitation(direct.replace(v.base32Encode(route0.publicKey), other), { now }), null)

  for (const bad of [
    null, '', 'hello', '0x0://0x0-840-6671-8290/dc8c62',
    direct + '&kind=direct', direct + '&extra=1', direct.replace('kind=', 'kind'),
    direct.replace(/sig=[a-z2-7]+/, 'sig=aaaa'), request.replace('exp=4102444800', 'exp=04102444800'),
  ]) assert.equal(v.parseInvitation(bad, { now }), null, String(bad))

  assert.throws(() => v.buildInvitation(route0, { kind: 'public' }), TypeError)
  assert.throws(() => v.buildInvitation(route0, { exp: 0 }), TypeError)
})

test('root phrase: 24 words round trip, wrong input is null', () => {
  assert.equal(rootSecretToPhrase(root), vectors.phrase)
  assert.equal(vectors.phrase.split(' ').length, 24)
  assert.deepEqual(phraseToRootSecret(vectors.phrase), root)
  assert.deepEqual(phraseToRootSecret(`  ${vectors.phrase.toUpperCase()}  `), root)
  const words = vectors.phrase.split(' ')
  assert.equal(phraseToRootSecret([...words.slice(0, 23), 'zoo'].join(' ')), null, 'checksum')
  assert.equal(phraseToRootSecret(words.slice(0, 12).join(' ')), null, '12 words')
  assert.equal(phraseToRootSecret(null), null)
  assert.throws(() => rootSecretToPhrase(Buffer.alloc(16)), TypeError)
})

test('identity_v2 flag is known and off by default', () => {
  assert.equal(resolveFeatureFlags().identity_v2, false)
  assert.equal(resolveFeatureFlags({ identity_v2: 'true' }).identity_v2, false)
  assert.equal(resolveFeatureFlags({ identity_v2: true }).identity_v2, true)
})

test('root identity store: create once, never overwrite, file is private', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), '0x0-root-'))
  const script = `
    const store = await import(${JSON.stringify(path.join(here, '../src/storage/root-identity.js'))})
    const out = { before: store.load() }
    const secret = store.create(Buffer.alloc(32, 7))
    out.loaded = store.load().toString('hex')
    try { store.create() } catch (e) { out.second = e.code }
    console.log(JSON.stringify(out))`
  const out = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, ZX0_HOME: home } }).toString())
  assert.equal(out.before, null)
  assert.equal(out.loaded, '07'.repeat(32))
  assert.equal(out.second, 'ROOT_IDENTITY_EXISTS')
  const file = path.join(home, 'root-identity.json')
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  fs.writeFileSync(file, '{"schemaVersion":1,"rootSecret":"zz"}')
  const bad = `const s = await import(${JSON.stringify(path.join(here, '../src/storage/root-identity.js'))}); try { s.load() } catch (e) { console.log(e.code) }`
  assert.equal(execFileSync(process.execPath, ['--input-type=module', '-e', bad], { env: { ...process.env, ZX0_HOME: home } }).toString().trim(), 'INVALID_ROOT_IDENTITY')
  fs.rmSync(home, { recursive: true, force: true })
})

console.log(`identity v2 tests: ${passed} passed`)
