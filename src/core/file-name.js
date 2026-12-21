// The name and type the sender gave a file. Both are the sender's words: before they are kept,
// shown in a page or handed to an agent, the name loses any folder, control characters and the
// characters that turn text around (so `photo<RLO>gpj.exe` cannot read as `photoexe.jpg`), and a
// type that is not a plain `type/subtype` is left out.
import { printable } from './terminal-text.js'

export const FILE_NAME_MAX = 255

// Always a usable name: 'file' when nothing is left.
export function cleanFilename(value) {
  if (typeof value !== 'string') return 'file'
  const name = printable(value, { oneLine: true }).split(/[\\/]/).pop().trim()
  const cut = [...name].slice(0, FILE_NAME_MAX).join('')
  return cut && cut !== '.' && cut !== '..' ? cut : 'file'
}

const MIME_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/

// The type in lower case, or null.
export function cleanMimeType(value) {
  if (typeof value !== 'string') return null
  const type = value.trim().toLowerCase()
  return MIME_RE.test(type) ? type : null
}
