// End-to-end encrypted notification previews (docs/adr/0011, addendum "Encrypted previews").
// Shared logic, no platform modules: the worklet (Bare) and the CLI (Node) keep identical
// copies (mobile/android/worklet/core/push-preview.js, cli/src/core/push-preview.js).
// Pure functions; all cryptography comes from a libsodium-like adapter
// (createSodiumPreviewCrypto) so Bare, Node and tests share one implementation.
//
// The receiver gives each peer, inside its push-cap frame, a preview public key `pk` (X25519,
// one per chat, derived on the device; the private key never leaves the phone's app and
// notification extension) and a random per-channel `tag`. The sender seals
//   { v: 1, tag, text?, p }         (text: the newest waiting message, <= 100 characters;
//                                    p: spaces, so the length says little about the text)
// to `pk`, and the relay forwards the result verbatim as `payload`:
//   payload = base64url( eph_pk[32] || nonce[12] || ciphertext || poly1305_tag[16] )
//   shared  = X25519(eph_sk, pk)
//   key     = HKDF-SHA256(ikm = shared, salt = eph_pk || pk, info = "0x0-push-preview-v1", L = 32)
//   aead    = ChaCha20-Poly1305 (IETF, 12-byte nonce), aad = "0x0-push-preview-v1"
// The same primitives are in Apple CryptoKit (Curve25519.KeyAgreement, HKDF<SHA256>,
// ChaChaPoly). The device shows the name it gave that tag itself, never a name from the sender.

export const PREVIEW_VERSION = 1
export const PREVIEW_INFO = '0x0-push-preview-v1'
export const PREVIEW_MODES = Object.freeze(['full', 'name', 'none'])
export const PREVIEW_TEXT_MAX = 100
export const PREVIEW_PAYLOAD_MAX = 1024
// Plaintext sizes in bytes: the largest still fits PREVIEW_PAYLOAD_MAX once sealed (60 bytes more).
export const PREVIEW_PAD = Object.freeze([256, 700])

const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
const KEY_RE = /^[A-Za-z0-9_-]{43}$/
const TAG_RE = /^[A-Za-z0-9_-]{22}$/
const PAYLOAD_RE = /^[A-Za-z0-9_-]+$/

// ---------------------------------------------------------------------------
// Bytes

export function toBase64Url (bytes) {
  let out = ''
  let i = 0
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2]
    out += B64URL[n >> 18] + B64URL[(n >> 12) & 63] + B64URL[(n >> 6) & 63] + B64URL[n & 63]
  }
  if (bytes.length - i === 1) {
    const n = bytes[i] << 16
    out += B64URL[n >> 18] + B64URL[(n >> 12) & 63]
  } else if (bytes.length - i === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8)
    out += B64URL[n >> 18] + B64URL[(n >> 12) & 63] + B64URL[(n >> 6) & 63]
  }
  return out
}

export function fromBase64Url (value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]*$/.test(value) || value.length % 4 === 1) return null
  const out = new Uint8Array(Math.floor(value.length * 3 / 4))
  let buffer = 0
  let bits = 0
  let o = 0
  for (const char of value) {
    buffer = ((buffer << 6) | B64URL.indexOf(char)) & 0xffffff
    bits += 6
    if (bits >= 8) {
      bits -= 8
      out[o++] = (buffer >> bits) & 0xff
    }
  }
  return out
}

// UTF-8 without TextEncoder (Bare). Lone surrogates become U+FFFD.
export function utf8 (value) {
  const out = []
  for (let i = 0; i < value.length; i++) {
    let c = value.charCodeAt(i)
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < value.length) {
      const d = value.charCodeAt(i + 1)
      if (d >= 0xdc00 && d <= 0xdfff) { c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00); i++ }
    }
    if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd
    if (c < 0x80) out.push(c)
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63))
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63))
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63))
  }
  return Uint8Array.from(out)
}

export function fromUtf8 (bytes) {
  let out = ''
  for (let i = 0; i < bytes.length;) {
    const b = bytes[i]
    let c
    let n
    if (b < 0x80) { c = b; n = 1 } else if ((b & 0xe0) === 0xc0) { c = b & 31; n = 2 } else if ((b & 0xf0) === 0xe0) { c = b & 15; n = 3 } else if ((b & 0xf8) === 0xf0) { c = b & 7; n = 4 } else return null
    if (i + n > bytes.length) return null
    for (let k = 1; k < n; k++) {
      if ((bytes[i + k] & 0xc0) !== 0x80) return null
      c = (c << 6) | (bytes[i + k] & 63)
    }
    out += String.fromCodePoint(c)
    i += n
  }
  return out
}

function concat (...parts) {
  let length = 0
  for (const part of parts) length += part.length
  const out = new Uint8Array(length)
  let offset = 0
  for (const part of parts) { out.set(part, offset); offset += part.length }
  return out
}

function view (bytes, length) {
  const u = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (length !== undefined && u.length !== length) throw new Error('invalid length')
  return u
}

// ---------------------------------------------------------------------------
// Crypto adapter (sodium-native in Bare and Node)

/**
 * @param {object} sodium sodium-native module
 * @param {{ alloc?: (n: number) => Uint8Array }} [options] e.g. b4a.alloc / Buffer.alloc
 */
export function createSodiumPreviewCrypto (sodium, options = {}) {
  const alloc = options.alloc || (n => new Uint8Array(n))
  const copy = bytes => { const out = alloc(bytes.length); out.set(bytes); return out }
  return {
    randomBytes (n) {
      const out = alloc(n)
      sodium.randombytes_buf(out)
      return view(out, n)
    },
    sha256 (input) {
      const out = alloc(32)
      sodium.crypto_hash_sha256(out, copy(input))
      return view(out, 32)
    },
    x25519KeyPair () {
      const publicKey = alloc(32)
      const secretKey = alloc(32)
      sodium.crypto_box_keypair(publicKey, secretKey)
      return { publicKey: view(publicKey, 32), secretKey: view(secretKey, 32) }
    },
    x25519PublicKey (secretKey) {
      const out = alloc(32)
      sodium.crypto_scalarmult_base(out, copy(secretKey))
      return view(out, 32)
    },
    // Throws on a low-order public key (all-zero shared secret).
    x25519 (secretKey, publicKey) {
      const out = alloc(32)
      sodium.crypto_scalarmult(out, copy(secretKey), copy(publicKey))
      return view(out, 32)
    },
    // Returns ciphertext || 16-byte tag (libsodium order).
    aeadEncrypt (key, nonce, plaintext, aad) {
      const out = alloc(plaintext.length + 16)
      sodium.crypto_aead_chacha20poly1305_ietf_encrypt(out, copy(plaintext), copy(aad), null, copy(nonce), copy(key))
      return view(out)
    },
    aeadDecrypt (key, nonce, sealed, aad) {
      if (sealed.length < 16) throw new Error('short')
      const out = alloc(sealed.length - 16)
      sodium.crypto_aead_chacha20poly1305_ietf_decrypt(out, null, copy(sealed), copy(aad), copy(nonce), copy(key))
      return view(out)
    }
  }
}

// ---------------------------------------------------------------------------
// HMAC / HKDF (RFC 2104 / RFC 5869) over the adapter's SHA-256; sodium-native has no HMAC-SHA256.

export function hmacSha256 (crypto, key, message) {
  let k = key.length > 64 ? crypto.sha256(key) : key
  const block = new Uint8Array(64)
  block.set(k)
  const inner = new Uint8Array(64)
  const outer = new Uint8Array(64)
  for (let i = 0; i < 64; i++) { inner[i] = block[i] ^ 0x36; outer[i] = block[i] ^ 0x5c }
  k = null
  return crypto.sha256(concat(outer, crypto.sha256(concat(inner, message))))
}

export function hkdfSha256 (crypto, ikm, salt, info, length = 32) {
  if (length < 1 || length > 255 * 32) throw new Error('invalid length')
  const prk = hmacSha256(crypto, salt.length ? salt : new Uint8Array(32), ikm)
  const out = new Uint8Array(length)
  let previous = new Uint8Array(0)
  for (let i = 1, offset = 0; offset < length; i++) {
    previous = hmacSha256(crypto, prk, concat(previous, info, Uint8Array.of(i)))
    out.set(previous.subarray(0, Math.min(32, length - offset)), offset)
    offset += 32
  }
  return out
}

// ---------------------------------------------------------------------------
// Validation and plaintext

export const isPreviewMode = value => PREVIEW_MODES.includes(value)
export const isPreviewKey = value => typeof value === 'string' && KEY_RE.test(value) && fromBase64Url(value)?.length === 32
export const isPreviewTag = value => typeof value === 'string' && TAG_RE.test(value) && fromBase64Url(value)?.length === 16
export const isPreviewPayload = value => typeof value === 'string' && value.length <= PREVIEW_PAYLOAD_MAX && PAYLOAD_RE.test(value)

/** A fresh random 16-byte channel tag (base64url, 22 chars). */
export function newPreviewTag (crypto) {
  return toBase64Url(view(crypto.randomBytes(16), 16))
}

/** At most `max` characters (code points, so emoji are never cut in half). */
export function truncatePreviewText (text, max = PREVIEW_TEXT_MAX) {
  if (typeof text !== 'string') return ''
  const chars = Array.from(text)
  return chars.length <= max ? text : chars.slice(0, max).join('')
}

/** The JSON that gets sealed: { v, tag } for 'name', { v, tag, text } for 'full', null for 'none'. */
export function previewPlaintext ({ mode, tag, text }) {
  if (!isPreviewTag(tag) || (mode !== 'full' && mode !== 'name')) return null
  const body = { v: PREVIEW_VERSION, tag }
  if (mode === 'full' && typeof text === 'string' && text.length) body.text = truncatePreviewText(text)
  return JSON.stringify(body)
}

/** Pad the JSON to one of PREVIEW_PAD bytes with a `p` field older receivers ignore. */
export function padPreview (plaintext) {
  if (typeof plaintext !== 'string') return plaintext
  const size = utf8(plaintext).length + 7 // ,"p":""
  const target = PREVIEW_PAD.find(n => n >= size)
  return target ? `${plaintext.slice(0, -1)},"p":"${' '.repeat(target - size)}"}` : plaintext
}

// ---------------------------------------------------------------------------
// Seal / open

const AAD = utf8(PREVIEW_INFO)

function deriveKey (crypto, shared, ephPublic, recipientPublic) {
  return hkdfSha256(crypto, shared, concat(ephPublic, recipientPublic), AAD, 32)
}

/**
 * Seal `plaintext` (string) to `publicKey` (base64url). Returns the payload string or null.
 * `ephemeral` / `nonce` are for test vectors only.
 */
export function sealPreview (crypto, publicKey, plaintext, { ephemeral, nonce } = {}) {
  try {
    const pk = fromBase64Url(publicKey)
    if (!isPreviewKey(publicKey) || typeof plaintext !== 'string') return null
    const eph = ephemeral
      ? { secretKey: view(ephemeral, 32), publicKey: crypto.x25519PublicKey(view(ephemeral, 32)) }
      : crypto.x25519KeyPair()
    const shared = crypto.x25519(eph.secretKey, pk)
    const key = deriveKey(crypto, shared, eph.publicKey, pk)
    const n = nonce ? view(nonce, 12) : view(crypto.randomBytes(12), 12)
    const sealed = crypto.aeadEncrypt(key, n, utf8(plaintext), AAD)
    const payload = toBase64Url(concat(eph.publicKey, n, sealed))
    return isPreviewPayload(payload) ? payload : null
  } catch {
    return null
  }
}

/** Open a payload with the recipient's X25519 secret key (32 bytes). Returns the parsed body or null. */
export function openPreview (crypto, secretKey, payload) {
  try {
    if (!isPreviewPayload(payload)) return null
    const raw = fromBase64Url(payload)
    if (!raw || raw.length < 32 + 12 + 16) return null
    const sk = view(secretKey, 32)
    const pk = crypto.x25519PublicKey(sk)
    const ephPublic = raw.subarray(0, 32)
    const key = deriveKey(crypto, crypto.x25519(sk, ephPublic), ephPublic, pk)
    const text = fromUtf8(crypto.aeadDecrypt(key, raw.subarray(32, 44), raw.subarray(44), AAD))
    const body = JSON.parse(text)
    if (body?.v !== PREVIEW_VERSION || !isPreviewTag(body.tag)) return null
    if (body.text !== undefined && typeof body.text !== 'string') return null
    delete body.p
    return body
  } catch {
    return null
  }
}

/**
 * Sender side: the payload for one notify, or null (preview off, bad key/tag, or too big).
 * `entry` is what the peer's push-cap frame said: { pk, tag, preview }.
 */
export function previewPayloadFor (crypto, entry, text) {
  if (!entry || (entry.preview !== 'full' && entry.preview !== 'name')) return null
  if (!isPreviewKey(entry.pk) || !isPreviewTag(entry.tag)) return null
  const full = sealPreview(crypto, entry.pk, padPreview(previewPlaintext({ mode: entry.preview, tag: entry.tag, text })))
  if (full) return full
  // Never exceed the relay's bound: fall back to the name only.
  return sealPreview(crypto, entry.pk, padPreview(previewPlaintext({ mode: 'name', tag: entry.tag })))
}
