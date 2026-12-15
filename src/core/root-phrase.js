import * as bip39 from 'bip39'
import { ROOT_SECRET_BYTES } from './identity-v2.js'

// The recovery phrase is the 32-byte root secret as 24 BIP39 English words
// (docs/adr/0005). It restores the root identity only: not contacts, history or PINs.
// Not to be confused with core/mnemonic.js, which re-encodes the public number.

export function rootSecretToPhrase(rootSecret) {
  if (!Buffer.isBuffer(rootSecret) || rootSecret.length !== ROOT_SECRET_BYTES) {
    throw new TypeError(`root secret must be a ${ROOT_SECRET_BYTES}-byte Buffer`)
  }
  return bip39.entropyToMnemonic(rootSecret.toString('hex'))
}

// Returns the root secret, or null for anything but a valid 24-word phrase.
export function phraseToRootSecret(phrase) {
  if (typeof phrase !== 'string') return null
  const words = phrase.trim().toLowerCase().split(/\s+/)
  if (words.length !== 24) return null
  try {
    const secret = Buffer.from(bip39.mnemonicToEntropy(words.join(' ')), 'hex')
    return secret.length === ROOT_SECRET_BYTES ? secret : null
  } catch {
    return null
  }
}
