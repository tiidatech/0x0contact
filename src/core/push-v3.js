// 0x0 push relay v3 — client protocol module.
//
// Pure ESM, no dependencies, no Buffer/TextEncoder/fetch globals: runs in Node and in Bare.
// All cryptography is injected through a `crypto` adapter so the CLI and the mobile worklet can
// use libsodium (sodium-native) and tests can use WebCrypto. Adapters for both are exported.
//
// Wire format and rationale: workers/notification/README.md ("API v3") and
// docs/adr/0011-push-relay-v3.md. The relay-side counterpart is workers/notification/src/v3.ts.
//
// Adapter interface (`PushCrypto`); every method may return a value or a Promise:
//   randomBytes(n)            -> Uint8Array(n) from a CSPRNG
//   sha256(bytes)             -> Uint8Array(32)
//   generateSigningKeyPair(seed?) -> { publicKey: Uint8Array(32), secretKey: Uint8Array }
//       seed (32 bytes) is optional: pass a KDF-derived seed (ADR 0005 `0x0ntfy_` context)
//       for deterministic keys, or omit it for a fresh random key.
//   sign(secretKey, message)  -> Uint8Array(64) Ed25519 detached signature

export const PROTOCOL_VERSION = 3
export const DOMAIN_ROUTE = '0x0-push-v3/route-id'
export const DOMAIN_MANAGE = '0x0-push-v3/manage'
export const DOMAIN_SEND = '0x0-push-v3/send-verifier'
export const DOMAIN_TOKEN = '0x0-push-v3/push-token'
export const MAX_REQUEST_TTL_MS = 5 * 60 * 1000
export const DEFAULT_REQUEST_TTL_MS = 2 * 60 * 1000
export const MAX_SEND_VERIFIERS = 16
export const CAPABILITY_PREFIX = '0x0push3'
/** Bounds of the optional encrypted preview in a notify body (32 + 12 + 16 bytes minimum). */
export const MIN_NOTIFY_PAYLOAD = 80
export const MAX_NOTIFY_PAYLOAD = 1024

export const PATHS = Object.freeze({
  register: '/v3/register',
  delete: '/v3/delete',
  notify: '/v3/notify'
})

const HEX32_RE = /^[0-9a-f]{64}$/
const IOS_TOKEN_RE = /^(?:[0-9a-f]{2}){32,100}$/
const ANDROID_TOKEN_RE = /^[A-Za-z0-9_:-]{1,512}$/
const NOTIFY_PAYLOAD_RE = /^[A-Za-z0-9_-]{80,1024}$/

// ---------------------------------------------------------------------------
// Bytes

export function toHex (bytes) {
  let out = ''
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0')
  return out
}

export function fromHex (value) {
  if (typeof value !== 'string' || !/^(?:[0-9a-f]{2})*$/.test(value)) throw new Error('invalid hex')
  const out = new Uint8Array(value.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(value.slice(i * 2, i * 2 + 2), 16)
  return out
}

/** ASCII-only encoder (every protocol string is ASCII); avoids depending on TextEncoder. */
export function ascii (value) {
  const out = new Uint8Array(value.length)
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code > 0x7e || (code < 0x20 && code !== 0x0a)) throw new Error('non-ascii input')
    out[i] = code
  }
  return out
}

function concat (...parts) {
  let length = 0
  for (const part of parts) length += part.length
  const out = new Uint8Array(length)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

function bytes (value, length, name) {
  const view = value instanceof Uint8Array ? value : null
  if (!view || (length !== undefined && view.length !== length)) throw new Error(`invalid ${name}`)
  return view
}

const ZERO = new Uint8Array([0])

async function hashHex (crypto, ...parts) {
  return toHex(bytes(await crypto.sha256(concat(...parts)), 32, 'sha256 output'))
}

// ---------------------------------------------------------------------------
// Crypto adapters

/**
 * libsodium adapter for sodium-native (Bare worklet and Node CLI) or any API-compatible binding.
 * @param {object} sodium sodium-native module
 * @param {{ alloc?: (n: number) => Uint8Array }} [options] allocate output buffers
 *   (defaults to `n => new Uint8Array(n)`; pass `b4a.alloc` / `Buffer.alloc` if the binding needs Buffers)
 */
export function createSodiumCrypto (sodium, options = {}) {
  const alloc = options.alloc || (n => new Uint8Array(n))
  return {
    randomBytes (n) {
      const out = alloc(n)
      sodium.randombytes_buf(out)
      return new Uint8Array(out.buffer, out.byteOffset, n)
    },
    sha256 (input) {
      const out = alloc(32)
      sodium.crypto_hash_sha256(out, input)
      return new Uint8Array(out.buffer, out.byteOffset, 32)
    },
    generateSigningKeyPair (seed) {
      const publicKey = alloc(32)
      const secretKey = alloc(64)
      if (seed) sodium.crypto_sign_seed_keypair(publicKey, secretKey, bytes(seed, 32, 'seed'))
      else sodium.crypto_sign_keypair(publicKey, secretKey)
      return { publicKey: new Uint8Array(publicKey.buffer, publicKey.byteOffset, 32), secretKey }
    },
    sign (secretKey, message) {
      const out = alloc(64)
      sodium.crypto_sign_detached(out, message, secretKey)
      return new Uint8Array(out.buffer, out.byteOffset, 64)
    }
  }
}

const PKCS8_ED25519_PREFIX = fromHex('302e020100300506032b657004220420')

/**
 * WebCrypto adapter (Node >= 20 `globalThis.crypto`, browsers, Workers). The secret key is the
 * 32-byte Ed25519 seed so it can be persisted the same way as a libsodium key.
 * @param {Crypto} webcrypto
 */
export function createWebCrypto (webcrypto) {
  const subtle = webcrypto.subtle
  async function importSeed (seed) {
    return subtle.importKey('pkcs8', concat(PKCS8_ED25519_PREFIX, bytes(seed, 32, 'seed')), { name: 'Ed25519' }, true, ['sign'])
  }
  return {
    randomBytes (n) {
      return webcrypto.getRandomValues(new Uint8Array(n))
    },
    async sha256 (input) {
      return new Uint8Array(await subtle.digest('SHA-256', input))
    },
    async generateSigningKeyPair (seed) {
      const secretKey = seed ? bytes(seed, 32, 'seed').slice() : webcrypto.getRandomValues(new Uint8Array(32))
      const privateKey = await importSeed(secretKey)
      const jwk = await subtle.exportKey('jwk', privateKey)
      const publicKey = fromBase64Url(jwk.x)
      return { publicKey, secretKey }
    },
    async sign (secretKey, message) {
      return new Uint8Array(await subtle.sign({ name: 'Ed25519' }, await importSeed(secretKey), message))
    }
  }
}

function fromBase64Url (value) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
  const out = []
  let buffer = 0
  let bits = 0
  for (const char of value) {
    const index = alphabet.indexOf(char)
    if (index < 0) throw new Error('invalid base64url')
    buffer = (buffer << 6) | index
    bits += 6
    if (bits >= 8) {
      bits -= 8
      out.push((buffer >> bits) & 0xff)
    }
  }
  return Uint8Array.from(out)
}

// ---------------------------------------------------------------------------
// Route, send capability, verifiers

/** route = SHA-256("0x0-push-v3/route-id" || 0x00 || publicKey[32] || context[32]), lowercase hex. */
export async function deriveRouteId (crypto, publicKey, context) {
  return hashHex(crypto, ascii(DOMAIN_ROUTE), ZERO, bytes(publicKey, 32, 'public key'), bytes(context, 32, 'context'))
}

/**
 * Create a new receiver-owned route. Persist the whole result locally (secretKey is the
 * management key: never send it to contacts, logs, IPC or backups).
 * @param {object} crypto PushCrypto adapter
 * @param {{ seed?: Uint8Array, context?: Uint8Array }} [options]
 */
export async function createRoute (crypto, options = {}) {
  const { publicKey, secretKey } = await crypto.generateSigningKeyPair(options.seed)
  const context = options.context ? bytes(options.context, 32, 'context') : bytes(await crypto.randomBytes(32), 32, 'random context')
  return {
    routeId: await deriveRouteId(crypto, bytes(publicKey, 32, 'public key'), context),
    publicKey: toHex(publicKey),
    context: toHex(context),
    secretKey
  }
}

/** A fresh 256-bit send secret (hex). Give it, with the route id, only to approved contacts. */
export async function createSendSecret (crypto) {
  return toHex(bytes(await crypto.randomBytes(32), 32, 'random secret'))
}

/** verifier = SHA-256("0x0-push-v3/send-verifier" || 0x00 || secret[32]); the relay stores only this. */
export async function sendVerifier (crypto, secretHex) {
  if (!HEX32_RE.test(secretHex)) throw new Error('invalid send secret')
  return hashHex(crypto, ascii(DOMAIN_SEND), ZERO, fromHex(secretHex))
}

export async function pushTokenHash (crypto, token) {
  return hashHex(crypto, ascii(DOMAIN_TOKEN), ZERO, ascii(token))
}

/** Compact capability string for approved P2P contacts: "0x0push3.<route>.<secret>". */
export function encodeSendCapability ({ routeId, secret }) {
  if (!HEX32_RE.test(routeId) || !HEX32_RE.test(secret)) throw new Error('invalid capability')
  return `${CAPABILITY_PREFIX}.${routeId}.${secret}`
}

export function decodeSendCapability (value) {
  if (typeof value !== 'string') return null
  const parts = value.split('.')
  if (parts.length !== 3 || parts[0] !== CAPABILITY_PREFIX || !HEX32_RE.test(parts[1]) || !HEX32_RE.test(parts[2])) return null
  return { routeId: parts[1], secret: parts[2] }
}

// ---------------------------------------------------------------------------
// Signed management requests

export async function canonicalManageMessage (crypto, request) {
  const isRegister = request.op === 'register'
  return [
    DOMAIN_MANAGE,
    `op:${request.op}`,
    `route:${request.route}`,
    `pk:${request.publicKey}`,
    `ctx:${request.context}`,
    `platform:${isRegister ? request.platform : '-'}`,
    `env:${isRegister ? request.environment : '-'}`,
    `token:${isRegister ? await pushTokenHash(crypto, request.token) : '-'}`,
    `send:${isRegister ? request.sendVerifiers.join(',') : '-'}`,
    `nonce:${request.nonce}`,
    `iat:${request.iat}`,
    `exp:${request.exp}`
  ].join('\n')
}

function requestTimes (options) {
  const now = options.now ?? Date.now()
  const ttl = options.ttlMs ?? DEFAULT_REQUEST_TTL_MS
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(ttl) || ttl < 1 || ttl > MAX_REQUEST_TTL_MS) throw new Error('invalid request time')
  return { iat: now, exp: now + ttl }
}

/** Sort + dedupe verifiers into the canonical order the relay requires. */
export function canonicalVerifiers (verifiers) {
  const list = [...new Set(verifiers)].sort()
  if (list.length < 1 || list.length > MAX_SEND_VERIFIERS || !list.every(v => HEX32_RE.test(v))) throw new Error('invalid send verifiers')
  return list
}

async function signRequest (crypto, route, unsigned) {
  const message = ascii(await canonicalManageMessage(crypto, unsigned))
  const sig = bytes(await crypto.sign(route.secretKey, message), 64, 'signature')
  return { ...unsigned, sig: toHex(sig) }
}

function baseRequest (route, op) {
  if (!HEX32_RE.test(route.routeId) || !HEX32_RE.test(route.publicKey) || !HEX32_RE.test(route.context)) throw new Error('invalid route')
  return {
    v: PROTOCOL_VERSION,
    op,
    route: route.routeId,
    publicKey: route.publicKey,
    context: route.context
  }
}

/**
 * Register, renew, change token/environment, or rotate send verifiers (full-state upsert).
 * Rotating: pass the new verifier set; secrets no longer listed stop working immediately.
 * @returns {Promise<{ method: 'POST', path: string, body: object }>}
 */
export async function buildRegisterRequest (crypto, route, { token, platform, environment, sendVerifiers, now, ttlMs }) {
  if (platform !== 'ios' && platform !== 'android') throw new Error('invalid platform')
  if (environment !== 'sandbox' && environment !== 'production') throw new Error('invalid environment')
  if (platform === 'android' && environment !== 'production') throw new Error('android uses production')
  if (!(platform === 'ios' ? IOS_TOKEN_RE : ANDROID_TOKEN_RE).test(token)) throw new Error('invalid push token')
  const { iat, exp } = requestTimes({ now, ttlMs })
  const nonce = toHex(bytes(await crypto.randomBytes(16), 16, 'nonce'))
  const unsigned = {
    ...baseRequest(route, 'register'),
    platform,
    environment,
    token,
    sendVerifiers: canonicalVerifiers(sendVerifiers),
    nonce,
    iat,
    exp
  }
  return { method: 'POST', path: PATHS.register, body: await signRequest(crypto, route, unsigned) }
}

/** Revoke the route (opt-out, PIN revoke, number renewal). Idempotent. */
export async function buildDeleteRequest (crypto, route, { now, ttlMs } = {}) {
  const { iat, exp } = requestTimes({ now, ttlMs })
  const nonce = toHex(bytes(await crypto.randomBytes(16), 16, 'nonce'))
  const unsigned = { ...baseRequest(route, 'delete'), nonce, iat, exp }
  return { method: 'POST', path: PATHS.delete, body: await signRequest(crypto, route, unsigned) }
}

/**
 * Sender side: the capability received from the receiver over an approved P2P channel.
 * `payload` (optional) is an end-to-end encrypted preview sealed to the receiver's device
 * (base64url, at most MAX_NOTIFY_PAYLOAD chars); the relay forwards it verbatim and cannot read it.
 */
export function buildNotifyRequest ({ routeId, secret, payload }) {
  if (!HEX32_RE.test(routeId) || !HEX32_RE.test(secret)) throw new Error('invalid capability')
  const body = { v: PROTOCOL_VERSION, route: routeId, secret }
  if (payload !== undefined && payload !== null) {
    if (typeof payload !== 'string' || !NOTIFY_PAYLOAD_RE.test(payload)) throw new Error('invalid payload')
    body.payload = payload
  }
  return { method: 'POST', path: PATHS.notify, body }
}

/**
 * Send a built request with an injected fetch (Bare has no global fetch). Never throws;
 * resolves to { accepted, leaseExpiresAt?, revision? }. Notify is always { accepted: false }:
 * the relay deliberately gives the same answer whether or not anything was sent.
 */
export async function sendRequest (fetchImpl, baseUrl, request) {
  try {
    const response = await fetchImpl(String(baseUrl).replace(/\/+$/, '') + request.path, {
      method: request.method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request.body)
    })
    const result = await response.json()
    return {
      accepted: result && result.accepted === true,
      leaseExpiresAt: typeof result?.leaseExpiresAt === 'number' ? result.leaseExpiresAt : undefined,
      revision: typeof result?.revision === 'number' ? result.revision : undefined
    }
  } catch {
    return { accepted: false }
  }
}
