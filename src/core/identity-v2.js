// Self-managed identity and key-bound routes (docs/adr/0005).
//
// This file is shared byte for byte with mobile/android/worklet/core/identity-v2.js
// and uses only libsodium, so the CLI (Node) and the worklet (Bare) derive the
// same keys. test/identity-v2.mjs checks both copies against one set of vectors.

import sodium from 'sodium-native'

export const ROOT_SECRET_BYTES = 32
const MAX_INDEX = Number.MAX_SAFE_INTEGER

// One 8-byte crypto_kdf context per purpose, so equal indexes never collide.
const CONTEXT = Object.freeze({
  root: '0x0root_',
  route: '0x0route',
  contact: '0x0cntct',
  notify: '0x0ntfy_',
})

const TOPIC_PREFIX = Buffer.from('0x0-v2-topic', 'utf8')
const INVITE_DOMAIN = '0x0-invite-v2'
const INVITE_PREFIX = '0x0://v2/'
export const INVITE_KINDS = Object.freeze(['request', 'direct'])

function assertBytes(value, length, name) {
  if (!Buffer.isBuffer(value) || value.length !== length) {
    throw new TypeError(`${name} must be a ${length}-byte Buffer`)
  }
}

function assertIndex(index) {
  if (!Number.isSafeInteger(index) || index < 0 || index > MAX_INDEX) {
    throw new RangeError('index must be a non-negative safe integer')
  }
}

export function generateRootSecret() {
  const secret = Buffer.alloc(ROOT_SECRET_BYTES)
  sodium.randombytes_buf(secret)
  return secret
}

function deriveSeed(rootSecret, purpose, index) {
  assertBytes(rootSecret, ROOT_SECRET_BYTES, 'root secret')
  assertIndex(index)
  const seed = Buffer.alloc(sodium.crypto_sign_SEEDBYTES)
  sodium.crypto_kdf_derive_from_key(seed, index, Buffer.from(CONTEXT[purpose], 'utf8'), rootSecret)
  return seed
}

export function keyPairFromSeed(seed) {
  assertBytes(seed, sodium.crypto_sign_SEEDBYTES, 'seed')
  const publicKey = Buffer.alloc(sodium.crypto_sign_PUBLICKEYBYTES)
  const secretKey = Buffer.alloc(sodium.crypto_sign_SECRETKEYBYTES)
  sodium.crypto_sign_seed_keypair(publicKey, secretKey, seed)
  return { publicKey, secretKey }
}

// The seeds are what Hyperswarm takes (`new Hyperswarm({ seed })`).
export const rootSeed = rootSecret => deriveSeed(rootSecret, 'root', 0)
export const routeSeed = (rootSecret, index) => deriveSeed(rootSecret, 'route', index)
export const contactSeed = (rootSecret, index) => deriveSeed(rootSecret, 'contact', index)
export const notifySeed = rootSecret => deriveSeed(rootSecret, 'notify', 0)

export const rootKeyPair = rootSecret => keyPairFromSeed(rootSeed(rootSecret))
export const routeKeyPair = (rootSecret, index) => keyPairFromSeed(routeSeed(rootSecret, index))
export const contactKeyPair = (rootSecret, index) => keyPairFromSeed(contactSeed(rootSecret, index))
export const notifyKeyPair = rootSecret => keyPairFromSeed(notifySeed(rootSecret))

// Hyperswarm topic for a route: public, but only the route key's holder can
// complete the Noise handshake that senders check with isRouteKey().
export function routeTopic(routePublicKey) {
  assertBytes(routePublicKey, sodium.crypto_sign_PUBLICKEYBYTES, 'route public key')
  const topic = Buffer.alloc(32)
  sodium.crypto_generichash(topic, Buffer.concat([TOPIC_PREFIX, routePublicKey]))
  return topic
}

// Senders call this on every connection before sending anything.
export function isRouteKey(remotePublicKey, routePublicKey) {
  return Buffer.isBuffer(remotePublicKey) && Buffer.isBuffer(routePublicKey) &&
    remotePublicKey.length === routePublicKey.length &&
    sodium.sodium_memcmp(remotePublicKey, routePublicKey)
}

// RFC 4648 base32, lowercase, no padding.
const B32 = 'abcdefghijklmnopqrstuvwxyz234567'

export function base32Encode(bytes) {
  let out = ''
  let bits = 0
  let value = 0
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31]
  return out
}

export function base32Decode(text) {
  if (typeof text !== 'string') return null
  const lower = text.toLowerCase()
  const out = []
  let bits = 0
  let value = 0
  for (const char of lower) {
    const digit = B32.indexOf(char)
    if (digit < 0) return null
    value = (value << 5) | digit
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255)
      bits -= 8
    }
  }
  // Leftover bits must be zero padding shorter than one byte, or the text is not canonical.
  if (bits >= 5 || (value & ((1 << bits) - 1)) !== 0) return null
  return Buffer.from(out)
}

function invitePayload(publicKey, kind, exp) {
  return Buffer.from(`${INVITE_DOMAIN}\n${publicKey.toString('hex')}\n${kind}\n${exp ?? ''}`, 'utf8')
}

// `exp` is a Unix time in seconds, or null for no expiry.
export function buildInvitation(routeKeys, { kind = 'direct', exp = null } = {}) {
  if (!INVITE_KINDS.includes(kind)) throw new TypeError('unknown invitation kind')
  if (exp !== null && (!Number.isSafeInteger(exp) || exp <= 0)) throw new TypeError('exp must be a positive integer')
  const signature = Buffer.alloc(sodium.crypto_sign_BYTES)
  sodium.crypto_sign_detached(signature, invitePayload(routeKeys.publicKey, kind, exp), routeKeys.secretKey)
  const params = [`kind=${kind}`]
  if (exp !== null) params.push(`exp=${exp}`)
  params.push(`sig=${base32Encode(signature)}`)
  return `${INVITE_PREFIX}${base32Encode(routeKeys.publicKey)}?${params.join('&')}`
}

const INVITE_RE = /^0x0:\/\/v2\/([a-z2-7]{52})\?([a-z0-9=&]+)$/i

// Returns { publicKey, kind, exp } for a valid, unexpired, correctly signed invitation, else null.
export function parseInvitation(text, { now = Math.floor(Date.now() / 1000) } = {}) {
  if (typeof text !== 'string') return null
  const match = INVITE_RE.exec(text.trim())
  if (!match) return null
  const publicKey = base32Decode(match[1])
  if (!publicKey || publicKey.length !== sodium.crypto_sign_PUBLICKEYBYTES) return null

  const params = new Map()
  for (const part of match[2].split('&')) {
    const eq = part.indexOf('=')
    if (eq <= 0) return null
    const key = part.slice(0, eq).toLowerCase()
    if (params.has(key)) return null
    params.set(key, part.slice(eq + 1))
  }
  for (const key of params.keys()) if (!['kind', 'exp', 'sig'].includes(key)) return null

  const kind = params.get('kind')?.toLowerCase()
  if (!INVITE_KINDS.includes(kind)) return null
  let exp = null
  if (params.has('exp')) {
    if (!/^[1-9][0-9]{0,15}$/.test(params.get('exp'))) return null
    exp = Number(params.get('exp'))
    if (!Number.isSafeInteger(exp) || exp <= now) return null
  }
  const signature = base32Decode(params.get('sig') ?? '')
  if (!signature || signature.length !== sodium.crypto_sign_BYTES) return null
  if (!sodium.crypto_sign_verify_detached(signature, invitePayload(publicKey, kind, exp), publicKey)) return null
  return { publicKey, kind, exp }
}
