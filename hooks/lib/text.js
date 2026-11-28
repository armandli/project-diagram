// Terminal cell width, wrapping and truncation. Pure.

const WIDE = /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]|\p{Extended_Pictographic}/u
const ZERO = /^[\p{M}\p{Default_Ignorable_Code_Point}]+$/u

export function cellWidth(s) {
  if (/^[ -~]*$/.test(s)) return s.length
  let w = 0
  for (const ch of Array.from(s)) w += ZERO.test(ch) ? 0 : WIDE.test(ch) ? 2 : 1
  return w
}

// Replace characters that would break cell alignment (wide, zero-width,
// control) so that one code point is always one cell in the canvas.
export function narrow(s) {
  let out = ''
  for (const ch of Array.from(String(s ?? ''))) {
    const code = ch.codePointAt(0)
    if (code < 32 || code === 127) { out += ' '; continue }
    if (ZERO.test(ch)) continue
    out += WIDE.test(ch) ? '?' : ch
  }
  return out
}

export function truncate(s, max) {
  const chars = Array.from(s)
  if (chars.length <= max) return s
  if (max <= 1) return chars.slice(0, max).join('')
  return chars.slice(0, max - 1).join('') + '…'
}

// Word-wrap to `width` cells, at most `maxLines` lines (last one ellipsized).
export function wrap(s, width, maxLines = Infinity) {
  const out = []
  for (const para of narrow(s).split('\n')) {
    const words = para.split(/\s+/).filter(Boolean)
    let line = ''
    for (const w0 of words) {
      let w = w0
      while (Array.from(w).length > width) {
        if (line) { out.push(line); line = '' }
        out.push(Array.from(w).slice(0, width).join(''))
        w = Array.from(w).slice(width).join('')
      }
      if (!line) line = w
      else if (Array.from(line).length + 1 + Array.from(w).length <= width) line += ' ' + w
      else { out.push(line); line = w }
    }
    if (line || !words.length) out.push(line)
  }
  while (out.length && out[out.length - 1] === '') out.pop()
  if (out.length > maxLines) {
    const kept = out.slice(0, maxLines)
    kept[maxLines - 1] = truncate(kept[maxLines - 1] + ' …', width)
    if (!kept[maxLines - 1].endsWith('…')) kept[maxLines - 1] = truncate(kept[maxLines - 1], width - 1) + '…'
    return kept
  }
  return out
}

export const len = (s) => Array.from(s).length
