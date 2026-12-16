// Number generation: CSPRNG + rejection sampling, unchanged legacy format.
import assert from 'assert'
import { generateNumber, uniformInt } from '../src/core/identity.js'

const NUMBER_RE = /^0x0-[1-9]\d{2}-[1-9]\d{3}-[1-9]\d{3}$/
const word = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b }
const fixed = values => { let i = 0; return size => { assert.equal(size, 4); return word(values[i++]) } }

// Format and range on real randomness.
for (let i = 0; i < 2000; i++) assert.match(generateNumber(), NUMBER_RE)

// Boundaries: the smallest and largest draws map to the segment ends.
assert.equal(generateNumber(fixed([0, 0, 0])), '0x0-100-1000-1000')
const top = n => 0x100000000 - (0x100000000 % n) - 1 // largest accepted draw for range n
assert.equal(generateNumber(fixed([top(900), top(9000), top(9000)])), '0x0-999-9999-9999')

// Rejection: draws at or above the unbiased limit are discarded, not folded with modulo.
assert.equal(uniformInt(900, fixed([top(900) + 1, 0xffffffff, 5])), 5)
assert.equal(uniformInt(9000, fixed([top(9000) + 1, 42])), 42)

// A broken random source fails instead of returning a biased number.
assert.throws(() => uniformInt(900, () => word(0xffffffff)), /unbiased/)
assert.throws(() => uniformInt(0), RangeError)
assert.throws(() => uniformInt(2 ** 33), RangeError)

// Rough uniformity: each first digit of the 3-digit segment appears ~1/9 of the time.
const counts = new Array(10).fill(0)
for (let i = 0; i < 18000; i++) counts[generateNumber()[4]]++
for (let d = 1; d <= 9; d++) assert.ok(counts[d] > 1600 && counts[d] < 2400, `digit ${d}: ${counts[d]}`)
assert.equal(counts[0], 0)

console.log('number generation tests: ok')
