// The short ids people type. Only the command layer uses this; everything else matches ids and
// keys exactly. A full id wins; a part must fit exactly one item.
// Returns { status: 'one', item } | { status: 'none' } | { status: 'ambiguous', matches }.
function resolveRef(items, idOf, input) {
  const ref = typeof input === 'string' ? input.trim() : ''
  if (!ref) return { status: 'none' }
  const exact = items.filter(item => idOf(item) === ref)
  const matches = exact.length ? exact : items.filter(item => idOf(item).startsWith(ref))
  if (matches.length === 1) return { status: 'one', item: matches[0] }
  return matches.length ? { status: 'ambiguous', matches } : { status: 'none' }
}

// `contact label`, `contact remove`.
export function resolveContactRef(contacts, input) {
  const { item, ...found } = resolveRef(contacts, c => c.id, input)
  return item ? { ...found, contact: item } : found
}

// `approve`: one requester among { pubKeyHex } threads, whose names are the first 16 characters
// of the key. A full 64-character key is accepted too and then has to match completely, and so is
// the device code `listen` and `requests` show (`b230-5ef6`, the key's first 8).
export function resolveRequesterRef(threads, input) {
  const ref = typeof input === 'string' ? input.trim().toLowerCase().replace(/…$/, '').replace(/^([0-9a-f]{4})-([0-9a-f]{4})$/, '$1$2') : ''
  if (!/^[0-9a-f]{1,64}$/.test(ref)) return { status: 'none' }
  const { item, ...found } = resolveRef(threads, t => t.pubKeyHex, ref.slice(0, 16))
  if (!item) return found
  return { ...found, thread: item, matches: key => key.startsWith(ref.length > 16 ? ref : item.pubKeyHex) }
}
