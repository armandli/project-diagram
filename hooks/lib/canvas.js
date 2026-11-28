// Scene → glyph raster with a style per cell. Pure; used by the viewer
// Client and by tests. Styles are interned so a viewport merges same-style runs.

// Distinct, mid-tone 256-color hues that read on dark and light backgrounds.
export const PALETTE = [39, 78, 214, 170, 44, 203, 141, 149, 220, 75, 209, 115, 183, 107, 167, 110]
export const GRAY = 244
export const PERSON = 152

const U = 1, D = 2, L = 4, R = 8

const LINE = {
  solid: { 3: '│', 1: '│', 2: '│', 12: '─', 4: '─', 8: '─', 10: '╭', 6: '╮', 9: '╰', 5: '╯', 11: '├', 7: '┤', 14: '┬', 13: '┴', 15: '┼' },
  thick: { 3: '┃', 1: '┃', 2: '┃', 12: '━', 4: '━', 8: '━', 10: '┏', 6: '┓', 9: '┗', 5: '┛', 11: '┣', 7: '┫', 14: '┳', 13: '┻', 15: '╋' },
  dotted: { 3: '┆', 1: '┆', 2: '┆', 12: '┄', 4: '┄', 8: '┄', 10: '╭', 6: '╮', 9: '╰', 5: '╯', 11: '├', 7: '┤', 14: '┬', 13: '┴', 15: '┼' },
}

const BORDERS = {
  single: ['┌', '┐', '└', '┘', '─', '│'],
  round: ['╭', '╮', '╰', '╯', '─', '│'],
  bold: ['┏', '┓', '┗', '┛', '━', '┃'],
  double: ['╔', '╗', '╚', '╝', '═', '║'],
  dashed: ['╭', '╮', '╰', '╯', '┄', '┆'],
  db: ['╭', '╮', '╰', '╯', '─', '│'],
  queue: ['╭', '╮', '╰', '╯', '─', '║'],
  diamond: ['╱', '╲', '╲', '╱', '─', '│'],
  note: ['┌', '◥', '└', '┘', '─', '│'],
  group: ['╭', '╮', '╰', '╯', '┄', '┆'],
  frame: ['┌', '┐', '└', '┘', '─', '│'],
}

// head glyphs by type and direction of travel (0 up, 1 down, 2 left, 3 right)
const HEADS = {
  arrow: ['▲', '▼', '◀', '▶'],
  open: ['^', 'v', '<', '>'],
  triangle: ['△', '▽', '◁', '▷'],
  diamond: ['◆', '◆', '◆', '◆'],
  odiamond: ['◇', '◇', '◇', '◇'],
  circle: ['○', '○', '○', '○'],
  cross: ['✕', '✕', '✕', '✕'],
}
const OPPOSITE = [1, 0, 3, 2]
const dirOf = (dx, dy) => dy < 0 ? 0 : dy > 0 ? 1 : dx < 0 ? 2 : 3
const BIT = [U, D, L, R]

export function colorOf(hue) {
  if (hue == null || hue === -1) return 'ansi256(' + GRAY + ')'
  if (hue === -2) return 'ansi256(' + PERSON + ')'
  return 'ansi256(' + PALETTE[hue % PALETTE.length] + ')'
}

// opts: { sel: nodeId | null }
export function rasterize(scene, opts = {}) {
  const W = Math.max(1, scene.w), H = Math.max(1, scene.h)
  const chars = new Array(W * H).fill(' ')
  const style = new Uint16Array(W * H)
  const styles = [{}]
  const styleIds = new Map([['', 0]])
  const st = (s) => {
    const key = (s.c ?? '') + '|' + (s.b ? 1 : 0) + (s.d ? 1 : 0) + (s.i ? 1 : 0) + (s.u ? 1 : 0)
    let id = styleIds.get(key)
    if (id === undefined) { id = styles.length; styles.push(s); styleIds.set(key, id) }
    return id
  }
  const put = (x, y, ch, sid) => { if (x >= 0 && y >= 0 && x < W && y < H) { chars[y * W + x] = ch; style[y * W + x] = sid } }
  const text = (x, y, s, sid, maxW = Infinity) => { let i = 0; for (const ch of s) { if (i >= maxW) break; put(x + i, y, ch, sid); i++ } }

  const sel = opts.sel ?? null
  const near = new Set()
  if (sel) {
    near.add(sel)
    for (const e of scene.edges) if (e.s !== 'life') { if (e.f === sel) near.add(e.t); if (e.t === sel) near.add(e.f) }
  }
  const hueOf = new Map(scene.nodes.map(n => [n.id, n.hue]))
  const dimmed = (id) => sel != null && !near.has(id)

  // groups, outermost first
  for (const g of scene.groups) {
    const isFrame = g.k === 'frame'
    const c = isFrame ? 'ansi256(' + GRAY + ')' : colorOf(g.hue)
    const sid = st({ c, d: sel != null })
    const [tl, tr, bl, br, h, v] = BORDERS[isFrame ? 'frame' : 'group']
    for (let x = g.x + 1; x < g.x + g.w - 1; x++) { put(x, g.y, h, sid); put(x, g.y + g.h - 1, h, sid) }
    for (let y = g.y + 1; y < g.y + g.h - 1; y++) { put(g.x, y, v, sid); put(g.x + g.w - 1, y, v, sid) }
    put(g.x, g.y, tl, sid); put(g.x + g.w - 1, g.y, tr, sid); put(g.x, g.y + g.h - 1, bl, sid); put(g.x + g.w - 1, g.y + g.h - 1, br, sid)
    const title = isFrame ? '[' + g.l + ']' : ' ' + g.l + ' '
    text(g.x + 2, g.y, title, st({ c, b: true, d: sel != null }), g.w - 4)
    if (g.div) for (const dv of g.div) {
      for (let x = g.x + 1; x < g.x + g.w - 1; x++) put(x, dv.y, '┄', sid)
      if (dv.l) text(g.x + 2, dv.y, dv.l, st({ c, b: true }), g.w - 4)
    }
  }

  // edges: accumulate line bits per cell, then draw glyphs
  const bits = new Uint8Array(W * H)
  const kind = new Uint8Array(W * H) // 1 solid, 2 thick, 3 dotted, 4 life
  const lit = new Uint8Array(W * H)
  const ehue = new Int16Array(W * H).fill(-100)
  const heads = []
  const tees = []
  const KIND = { solid: 1, thick: 2, dotted: 3, life: 4, invis: 0 }
  for (const e of scene.edges) {
    const k = KIND[e.s] ?? 1
    if (!k) continue
    const isLit = sel != null && (e.f === sel || e.t === sel) && e.s !== 'life'
    const hue = e.s === 'life' ? -1 : (hueOf.get(e.f) ?? -1)
    const p = e.p
    const pts = []
    for (let i = 0; i + 1 < p.length; i += 2) pts.push([p[i], p[i + 1]])
    if (pts.length < 2) continue
    const mark = (x, y, b) => {
      if (x < 0 || y < 0 || x >= W || y >= H) return
      const i = y * W + x
      if (k === 4) { if (!bits[i]) { kind[i] = 4; bits[i] = U | D } return }
      if (kind[i] === 4) bits[i] = 0
      bits[i] |= b
      if (!kind[i] || kind[i] === 4 || isLit) kind[i] = k
      if (isLit) lit[i] = 1
      if (isLit || ehue[i] === -100) ehue[i] = hue
    }
    for (let s = 1; s < pts.length; s++) {
      let [x, y] = pts[s - 1]
      const [x1, y1] = pts[s]
      while (x !== x1 || y !== y1) {
        const dx = Math.sign(x1 - x), dy = Math.sign(y1 - y)
        const d = dirOf(dx, dy)
        mark(x, y, BIT[d])
        x += dx; y += dy
        mark(x, y, BIT[OPPOSITE[d]])
      }
    }
    if (k === 4) continue
    // connect to node borders
    const [sx, sy] = pts[0], [ex, ey] = pts[pts.length - 1]
    if (e.ss) { const td = { t: 1, b: 0, l: 3, r: 2 }[e.ss]; mark(sx, sy, BIT[td]); tees.push([sx, sy, td, isLit, hue]) }
    if (e.ts) { const td = { t: 1, b: 0, l: 3, r: 2 }[e.ts]; if (e.hd === 'none') { mark(ex, ey, BIT[td]); tees.push([ex, ey, td, isLit, hue]) } }
    // heads
    const last = pts[pts.length - 2]
    const travel = dirOf(Math.sign(ex - last[0]), Math.sign(ey - last[1]))
    if (e.hd && e.hd !== 'none') heads.push([ex, ey, HEADS[e.hd]?.[travel] ?? '▶', isLit, hue])
    const second = pts[1]
    const startTravel = dirOf(Math.sign(second[0] - sx), Math.sign(second[1] - sy))
    if (e.tl && e.tl !== 'none') heads.push([sx, sy, HEADS[e.tl]?.[OPPOSITE[startTravel]] ?? '◀', isLit, hue])
  }
  const edgeStyle = (i) => {
    const hue = ehue[i] === -100 ? -1 : ehue[i]
    if (lit[i]) return st({ c: colorOf(hue), b: true })
    if (kind[i] === 4) return st({ c: 'ansi256(' + GRAY + ')', d: true })
    return st({ c: colorOf(hue), d: sel != null })
  }
  for (let i = 0; i < W * H; i++) {
    if (!bits[i]) continue
    if (kind[i] === 4 && chars[i] !== ' ') continue // lifelines pass under frames
    const set = kind[i] === 2 ? LINE.thick : kind[i] === 3 || kind[i] === 4 ? LINE.dotted : LINE.solid
    chars[i] = set[bits[i]] ?? '┼'
    style[i] = edgeStyle(i)
  }
  for (const [x, y, ch, isLit, hue] of heads) put(x, y, ch, st({ c: colorOf(hue), b: isLit || sel == null, d: sel != null && !isLit }))

  // labels
  for (const e of scene.edges) {
    if (!e.l || e.lx == null) continue
    const isLit = sel != null && (e.f === sel || e.t === sel)
    const hue = hueOf.get(e.f) ?? -1
    text(e.lx, e.ly, e.l, st({ c: isLit ? colorOf(hue) : undefined, b: isLit, d: sel != null && !isLit }))
  }

  // nodes
  for (const n of scene.nodes) {
    const id = n.mirror ?? n.id
    const isSel = sel != null && id === sel
    const dim = dimmed(id)
    const c = n.k === 'note' ? 'ansi256(' + GRAY + ')' : colorOf(n.hue)
    const bset = BORDERS[isSel ? 'bold' : n.b] ?? BORDERS.single
    const [tl, tr, bl, br, h, v] = bset
    const bs = st({ c, b: isSel, d: dim })
    for (let y = n.y + 1; y < n.y + n.h - 1; y++) for (let x = n.x + 1; x < n.x + n.w - 1; x++) put(x, y, ' ', 0)
    for (let x = n.x + 1; x < n.x + n.w - 1; x++) { put(x, n.y, h, bs); put(x, n.y + n.h - 1, h, bs) }
    for (let y = n.y + 1; y < n.y + n.h - 1; y++) { put(n.x, y, v, bs); put(n.x + n.w - 1, y, v, bs) }
    put(n.x, n.y, tl, bs); put(n.x + n.w - 1, n.y, tr, bs); put(n.x, n.y + n.h - 1, bl, bs); put(n.x + n.w - 1, n.y + n.h - 1, br, bs)
    let row = n.y + 1
    if (n.rim) { for (let x = n.x + 1; x < n.x + n.w - 1; x++) put(x, row, '─', bs); put(n.x, row, '├', bs); put(n.x + n.w - 1, row, '┤', bs); row++ }
    const inner = n.w - 4
    const seps = new Set(n.sep ?? [])
    n.lines.forEach(([t, s, a], i) => {
      if (seps.has(i)) { for (let x = n.x + 1; x < n.x + n.w - 1; x++) put(x, row, '─', bs); put(n.x, row, '├', bs); put(n.x + n.w - 1, row, '┤', bs); row++ }
      const w = Array.from(t).length
      const x = a === 'c' ? n.x + 2 + Math.floor((inner - w) / 2) : n.x + 2
      const ts = s === 'title' ? st({ c, b: true, d: dim, i: isSel }) :
        s === 'label' ? st({ b: isSel, d: dim, i: isSel }) :
        s === 'stereo' ? st({ c, d: true }) :
        s === 'desc' || s === 'note' ? st({ d: true }) : st({ d: dim })
      text(x, row, t, ts, inner)
      row++
    })
    if (n.child && !n.mirror) text(n.x + n.w - 3, n.y, '⊞', st({ c, b: true, d: dim }))
  }
  // tees where edges meet node borders (after nodes so they overwrite)
  for (const [x, y, td, isLit, hue] of tees) {
    const bx = x + (td === 2 ? -1 : td === 3 ? 1 : 0), by = y + (td === 0 ? -1 : td === 1 ? 1 : 0)
    if (bx < 0 || by < 0 || bx >= W || by >= H) continue
    const cur = chars[by * W + bx]
    if (!'─━═┄│┃║┆'.includes(cur)) continue
    const tee = td === 0 ? '┬' : td === 1 ? '┴' : td === 2 ? '├' : '┤'
    chars[by * W + bx] = tee
  }
  return { w: W, h: H, chars, style, styles }
}

// One viewport of a raster as rows of [text, styleId] runs.
export function viewportRuns(r, vx, vy, cols, rows) {
  const out = []
  for (let y = 0; y < rows; y++) {
    const sy = vy + y
    const runs = []
    let cur = -1, buf = ''
    for (let x = 0; x < cols; x++) {
      const sx = vx + x
      let ch = ' ', sid = 0
      if (sy >= 0 && sy < r.h && sx >= 0 && sx < r.w) { ch = r.chars[sy * r.w + sx]; sid = r.style[sy * r.w + sx] }
      if (sid !== cur && buf) { runs.push([buf, cur]); buf = '' }
      cur = sid
      buf += ch
    }
    if (buf) runs.push([buf, cur])
    out.push(runs)
  }
  return out
}

// Plain text dump (tests, debugging, the model's view of a layer).
export function rasterToText(r) {
  const lines = []
  for (let y = 0; y < r.h; y++) lines.push(r.chars.slice(y * r.w, (y + 1) * r.w).join('').replace(/\s+$/, ''))
  return lines.join('\n')
}
