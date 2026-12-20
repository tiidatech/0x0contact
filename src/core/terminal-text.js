// Text that came from someone else (a message, a file name), made safe to print to a terminal.
// A terminal acts on control characters: an escape sequence in a message could retitle the
// window, recolor or hide text, write to the clipboard (OSC 52), and a lone \r could overwrite
// the line with a fake `[time] [label]` message. Only what goes to a person's terminal is
// cleaned: what is stored, and --json output (JSON escapes every control character), stay as
// they were sent.

// Sequences that carry a string, ended by BEL or ST: OSC (title, clipboard, links), DCS, SOS, PM,
// APC, in their 7-bit (ESC ]) and 8-bit (\x9d) forms. One that never ends loses only its
// introducer below, so a message cannot hide the rest of itself.
const STRING_SEQUENCE = /(?:\x1b[\]PX^_]|[\x90\x98\x9d\x9e\x9f])[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)/g
// CSI: colors, cursor moves, clearing (ESC [ … or \x9b …).
const CSI = /(?:\x1b\[|\x9b)[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]/g
// Any other escape: ESC, intermediates, one final character (ESC c resets the terminal).
const ESCAPE = /\x1b[\x20-\x2f]*[\x30-\x7e]/g
// What is left of C0 (but \t and \n) and C1, DEL included; a lone \r too.
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g
// Characters that turn text around or hide in it, which a name may not hold either (peer-name.js):
// bidi embeddings, overrides and isolates (a time or a label shown backwards), zero-width space,
// direction marks, BOM. The zero width joiner and non-joiner stay: emoji and some scripts need them.
// Line and paragraph separators are taken as the line breaks they mean.
const INVISIBLE = /[\u200B\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g
// Put before every further line of someone's text in a human listing, so that a line break in a
// message cannot start what looks like a new line from someone else.
export const CONTINUED = '  │ '

// `oneLine`: line breaks shown as ⏎, for a preview that has to stay on one line. `block`: every
// further line starts with CONTINUED, for a message printed after a `[time] sender:` prefix.
export function printable(text, { oneLine = false, block = false } = {}) {
  let out = String(text ?? '')
    .replace(/\r\n|[\u2028\u2029]/g, '\n')
    .replace(STRING_SEQUENCE, '')
    .replace(CSI, '')
    .replace(ESCAPE, '')
    .replace(CONTROL, '')
    .replace(INVISIBLE, '')
  if (oneLine) out = out.replace(/\n/g, ' ⏎ ').replace(/\t/g, ' ')
  else if (block) out = out.replace(/\n/g, `\n${CONTINUED}`)
  return out
}

// A local date and time that reads the same in every locale: 2026-12-19 14:05.
export function localDateTime(ms) {
  const d = new Date(ms)
  const two = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`
}
