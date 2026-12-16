import crypto from 'crypto'

// Number format: 0x0-NNN-NNNN-NNNN (segments 100-999, 1000-9999, 1000-9999),
// 72,900,000,000 values. Drawn from the OS CSPRNG with rejection sampling so
// every value is equally likely. The number is a display / legacy routing alias,
// not a unique or authenticated identity (docs/adr/0005, number-collision memo).

const UINT32_RANGE = 0x100000000

// Uniform integer in [0, range) for 0 < range <= 2^32, without modulo bias.
export function uniformInt(range, randomBytes = crypto.randomBytes) {
  if (!Number.isSafeInteger(range) || range <= 0 || range > UINT32_RANGE) throw new RangeError('range must be 1..2^32')
  const limit = UINT32_RANGE - (UINT32_RANGE % range)
  for (let attempt = 0; attempt < 64; attempt++) {
    const value = randomBytes(4).readUInt32BE(0)
    if (value < limit) return value % range
  }
  throw new Error('random source failed to produce an unbiased value')
}

export function generateNumber(randomBytes = crypto.randomBytes) {
  const seg3 = 100 + uniformInt(900, randomBytes)
  const seg4a = 1000 + uniformInt(9000, randomBytes)
  const seg4b = 1000 + uniformInt(9000, randomBytes)
  return `0x0-${seg3}-${seg4a}-${seg4b}`
}
