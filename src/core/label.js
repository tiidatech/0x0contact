// A label: a note of my own on a PIN or a contact (who it is for). Labels are printed in lists
// that keep one line per item, and come from the command line, the web UI and an MCP agent
// (create_pin), so they follow the rules of a name (peer-name.js): one line, no control
// characters, nothing that changes the direction of text or hides what it says.
import { printable } from './terminal-text.js'

export const LABEL_MAX = 100 // characters, as the web UI and the MCP tool take it

// The same characters as FORBIDDEN in peer-name.js (kept apart: that file is shared with the apps).
const FORBIDDEN = /[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u115F\u1160\u180E\u200B\u200E\u200F\u2028-\u202E\u2060-\u206F\u3164\uFEFF\uFFA0\uFFF9-\uFFFB]/

// What `pin new`, `setup` and `contact add` / `contact label` say when cleanLabel refuses one.
export const LABEL_LINE = `// a label is up to ${LABEL_MAX} characters, on one line, without control characters`

// A label as given → the label to keep (spaces around it dropped, '' = none), or null when it
// cannot be used.
export function cleanLabel(value) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') return null
  let label = value
  try { label = label.normalize('NFC') } catch {}
  if (FORBIDDEN.test(label)) return null
  label = label.trim()
  if ([...label].length > LABEL_MAX) return null
  return label
}

// A stored label as printed: one kept from before these rules may still hold anything.
export const labelText = label => printable(label ?? '', { oneLine: true })
