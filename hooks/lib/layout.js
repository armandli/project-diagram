// Layout: diagram model → scene (cell coordinates). Pure and deterministic.
//
// Graphs: clusters (subgraphs, C4 boundaries, namespaces) are laid out
// recursively as compound boxes; inside each cluster a layered (Sugiyama-lite)
// placement ranks children along the flow direction, orders them by barycenter
// and spaces them. Edges are then routed orthogonally over the whole canvas with
// A* (bend, crossing and overlap penalties), and labels placed on free cells.
//
// Scene: { w, h, kind, nodes, groups, edges, notes }
//   node  { id, x, y, w, h, lines: [[text, style, align]], sep: [row], b, k, ext }
//   group { id, x, y, w, h, l, d, k }
//   edge  { f, t, p: [x0,y0,x1,y1,...], s, hd, tl, l, lx, ly, ss, ts }

import { wrap, truncate, narrow, len } from './text.js'

export const LAYOUT_VERSION = 4

export function layoutDiagram(d) {
  if (d.type === 'sequence') return layoutSequence(d)
  if (!d.nodes || !d.nodes.length) return { w: 1, h: 1, kind: d.type, nodes: [], groups: [], edges: [] }
  return layoutGraph(d)
}

// ---------- boxes ----------

const BORDER_BY_KIND = {
  person: 'round', system: 'bold', container: 'single', component: 'round', db: 'db', queue: 'queue',
  decision: 'diamond', class: 'single', node: 'single', note: 'note',
}
const BORDER_BY_SHAPE = { round: 'round', stadium: 'round', circle: 'round', subroutine: 'double', hexagon: 'diamond', diamond: 'diamond', db: 'db', queue: 'queue', person: 'round', doc: 'single', parallelogram: 'single', trapezoid: 'single', flag: 'single' }

function makeBox(n, type) {
  const lines = []
  const sep = []
  let maxInner
  if (type === 'c4') {
    maxInner = 30
    const stereo = n.level === 'person' ? 'person' : (n.level || n.kind)
    const tag = '«' + stereo + (n.kind === 'db' && n.level !== 'person' ? ' db' : '') + (n.kind === 'queue' ? ' queue' : '') + (n.tech ? ': ' + n.tech : '') + '»'
    lines.push([truncate(narrow(tag), maxInner), 'stereo', 'c'])
    wrap(n.label, maxInner - 2, 2).forEach((l, i) => lines.push([(n.kind === 'person' && i === 0 ? '☺ ' : '') + l, 'title', 'c']))
    if (n.desc) for (const l of wrap(n.desc, maxInner, 3)) lines.push([l, 'desc', 'c'])
  } else if (type === 'class') {
    maxInner = 40
    if (n.stereo) lines.push([truncate('«' + narrow(n.stereo) + '»', maxInner), 'stereo', 'c'])
    lines.push([truncate(narrow(n.label), maxInner), 'title', 'c'])
    const [attrs, methods] = n.sections ?? [[], []]
    const capList = (list) => list.length > 8 ? [...list.slice(0, 7), '… ' + (list.length - 7) + ' more'] : list
    if (attrs.length || methods.length) {
      sep.push(lines.length)
      for (const a of capList(attrs)) lines.push([truncate(narrow(a), maxInner), 'member', 'l'])
      if (methods.length) {
        sep.push(lines.length)
        for (const m of capList(methods)) lines.push([truncate(narrow(m), maxInner), 'member', 'l'])
      }
    }
  } else {
    maxInner = 26
    wrap(n.label, maxInner - 2, 4).forEach((l, i) => lines.push([(n.kind === 'person' && i === 0 ? '☺ ' : '') + l, 'label', 'c']))
    if (!lines.length) lines.push(['', 'label', 'c'])
  }
  let inner = 0
  for (const [t] of lines) inner = Math.max(inner, len(t))
  const minInner = type === 'c4' ? 14 : 3
  inner = Math.max(inner, minInner)
  const b = n.ext ? 'dashed' : (type === 'flowchart' ? (BORDER_BY_SHAPE[n.shape] ?? BORDER_BY_KIND[n.kind] ?? 'single') : (BORDER_BY_KIND[n.kind] ?? 'single'))
  const rim = b === 'db' ? 1 : 0
  return {
    id: n.id, w: inner + 4, h: lines.length + sep.length + 2 + rim,
    lines, sep, b, k: n.kind, ext: Boolean(n.ext), rim,
  }
}

// ---------- graph layout ----------

function layoutGraph(d) {
  const dir = d.direction || 'TB'
  const vertical = dir === 'TB' || dir === 'BT'
  const reverse = dir === 'BT' || dir === 'RL'

  const groupById = new Map()
  for (const g of d.groups) groupById.set(g.id, { ...g, children: [] })
  // guard against parent cycles
  for (const g of groupById.values()) {
    const seen = new Set([g.id])
    let p = g.parent
    while (p && groupById.has(p)) { if (seen.has(p)) { g.parent = null; break } seen.add(p); p = groupById.get(p).parent }
    if (g.parent && !groupById.has(g.parent)) g.parent = null
  }
  const parentOf = new Map()
  const boxes = new Map()
  for (const n of d.nodes) {
    boxes.set(n.id, makeBox(n, d.type))
    const p = n.group && groupById.has(n.group) ? n.group : null
    parentOf.set(n.id, p)
  }
  for (const g of groupById.values()) parentOf.set(g.id, g.parent ?? null)
  const rootChildren = []
  for (const [id, p] of parentOf) {
    if (p == null) rootChildren.push(id)
    else groupById.get(p).children.push(id)
  }
  // keep declaration order: nodes then groups as they appeared
  const order = new Map()
  let k = 0
  for (const it of [...d.groups, ...d.nodes].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))) if (!order.has(it.id)) order.set(it.id, k++)
  const byOrder = (a, b) => order.get(a) - order.get(b)
  rootChildren.sort(byOrder)
  for (const g of groupById.values()) g.children.sort(byOrder)
  // drop empty groups (nothing to draw)
  const nonEmpty = (id) => !groupById.has(id) || groupById.get(id).children.some(nonEmpty)

  const edges = d.edges.filter(e => e.from !== e.to && parentOf.has(e.from) && parentOf.has(e.to))
  const ancestors = (id) => { const out = [id]; let p = parentOf.get(id); while (p != null) { out.push(p); p = parentOf.get(p) } return out }
  const anc = new Map()
  for (const id of parentOf.keys()) anc.set(id, ancestors(id))
  const childOf = (cluster, id) => {
    const a = anc.get(id)
    if (cluster == null) return a[a.length - 1]
    const i = a.indexOf(cluster)
    return i > 0 ? a[i - 1] : null
  }

  const local = new Map() // id -> {x,y} relative to parent cluster content origin
  const size = new Map()  // id -> {w,h}
  for (const [id, b] of boxes) size.set(id, { w: b.w, h: b.h })

  const PAD = { l: 3, r: 3, t: 3, b: 2 }

  function layoutCluster(cluster, children) {
    children = children.filter(nonEmpty)
    for (const c of children) if (groupById.has(c)) {
      const g = groupById.get(c)
      const inner = layoutCluster(c, g.children)
      const titleW = len(narrow(g.label)) + 6
      size.set(c, { w: Math.max(inner.w + PAD.l + PAD.r, titleW, 12), h: inner.h + PAD.t + PAD.b })
    }
    const set = new Set(children)
    const pairs = []
    const labelLen = new Map()
    for (const e of edges) {
      const a = childOf(cluster, e.from), b = childOf(cluster, e.to)
      if (a == null || b == null || a === b || !set.has(a) || !set.has(b)) continue
      pairs.push([a, b, e])
    }
    const prio = (c) => {
      const b = boxes.get(c)
      return b && b.k === 'person' ? 0 : 1
    }
    const pos = placeLayered(children, pairs, size, vertical, reverse, prio)
    let w = 0, h = 0
    for (const c of children) {
      const p = pos.get(c)
      local.set(c, p)
      const s = size.get(c)
      w = Math.max(w, p.x + s.w)
      h = Math.max(h, p.y + s.h)
    }
    return { w, h }
  }

  const MARGIN = 2
  const rootSize = layoutCluster(null, rootChildren)
  const abs = new Map()
  function place(children, ox, oy) {
    for (const c of children.filter(nonEmpty)) {
      const p = local.get(c)
      if (!p) continue
      const x = ox + p.x, y = oy + p.y
      abs.set(c, { x, y, ...size.get(c) })
      if (groupById.has(c)) place(groupById.get(c).children, x + PAD.l, y + PAD.t)
    }
  }
  place(rootChildren, MARGIN, MARGIN)

  const W = rootSize.w + MARGIN * 2 + 2
  const H = rootSize.h + MARGIN * 2 + 1

  const nodes = []
  for (const n of d.nodes) {
    const r = abs.get(n.id)
    if (!r) continue
    const b = boxes.get(n.id)
    nodes.push({ id: n.id, x: r.x, y: r.y, w: r.w, h: r.h, lines: b.lines, sep: b.sep, b: b.b, k: b.k, ext: b.ext, rim: b.rim })
  }
  const groups = []
  const depthOf = (id) => anc.get(id).length - 1
  for (const g of d.groups) {
    const r = abs.get(g.id)
    if (!r) continue
    groups.push({ id: g.id, x: r.x, y: r.y, w: r.w, h: r.h, l: narrow(g.label), d: depthOf(g.id), k: g.kind })
  }
  groups.sort((a, b) => a.d - b.d)

  const routed = routeEdges(edges, abs, nodes, groups, W, H, vertical, d.type)
  return { w: W, h: H, kind: d.type, dir, nodes, groups, edges: routed }
}

// Layered placement of one cluster's children. Returns local positions.
function placeLayered(children, pairs, size, vertical, reverse, prio = () => 1) {
  const pos = new Map()
  if (!children.length) return pos
  const idx = new Map(children.map((c, i) => [c, i]))
  const succ = children.map(() => new Set())
  const pred = children.map(() => new Set())
  // break cycles by DFS
  const state = new Array(children.length).fill(0)
  const dag = []
  const adj = children.map(() => [])
  for (const [a, b] of pairs) adj[idx.get(a)].push(idx.get(b))
  const back = new Set()
  const visit = (u) => {
    state[u] = 1
    for (const v of adj[u]) {
      if (state[v] === 1) back.add(u + ':' + v)
      else if (state[v] === 0) visit(v)
    }
    state[u] = 2
  }
  // start from people, then sources, then the rest: back edges point at those
  const indeg0 = children.map(() => 0)
  for (const [, b] of pairs) indeg0[idx.get(b)]++
  const starts = children.map((c, i) => i).sort((a, b) => prio(children[a]) - prio(children[b]) || (indeg0[a] > 0) - (indeg0[b] > 0) || a - b)
  for (const i of starts) if (state[i] === 0) visit(i)
  for (const [a, b] of pairs) {
    let u = idx.get(a), v = idx.get(b)
    if (back.has(u + ':' + v)) [u, v] = [v, u]
    if (u === v || succ[u].has(v)) continue
    succ[u].add(v); pred[v].add(u)
    dag.push([u, v])
  }
  // longest-path ranks
  const rank = new Array(children.length).fill(0)
  const indeg = pred.map(p => p.size)
  const queue = []
  for (let i = 0; i < children.length; i++) if (indeg[i] === 0) queue.push(i)
  const topo = []
  while (queue.length) {
    const u = queue.shift()
    topo.push(u)
    for (const v of succ[u]) { rank[v] = Math.max(rank[v], rank[u] + 1); if (--indeg[v] === 0) queue.push(v) }
  }
  // pull sources down next to their first successor
  for (let t = topo.length - 1; t >= 0; t--) {
    const u = topo[t]
    if (pred[u].size === 0 && succ[u].size > 0) rank[u] = Math.max(0, Math.min(...[...succ[u]].map(v => rank[v])) - 1)
  }
  const connected = children.map((_, i) => succ[i].size + pred[i].size > 0)
  const isolated = children.map((_, i) => i).filter(i => !connected[i])
  let maxRank = Math.max(0, ...rank.filter((_, i) => connected[i]))
  if (isolated.length) {
    if (isolated.length === children.length) {
      // no edges at all: a grid, wider than tall along the cross axis
      const perRank = Math.max(1, Math.ceil(Math.sqrt(isolated.length * (vertical ? 1.5 : 0.7))))
      isolated.forEach((i, k) => { rank[i] = Math.floor(k / perRank) })
    } else {
      // spread loose items over the sparsest ranks
      const count = new Array(maxRank + 1).fill(0)
      for (let i = 0; i < children.length; i++) if (connected[i]) count[rank[i]]++
      for (const i of isolated) {
        let best = 0
        for (let r = 1; r <= maxRank; r++) if (count[r] < count[best]) best = r
        rank[i] = best
        count[best]++
      }
    }
  }
  maxRank = Math.max(...rank)
  const ranks = Array.from({ length: maxRank + 1 }, () => [])
  for (let i = 0; i < children.length; i++) ranks[rank[i]].push(i)

  // barycenter ordering
  const at = new Array(children.length).fill(0)
  const renumber = () => ranks.forEach(r => r.forEach((u, k) => { at[u] = k }))
  renumber()
  const bary = (u, nbrs) => {
    if (!nbrs.size) return at[u]
    let s = 0
    for (const v of nbrs) s += at[v]
    return s / nbrs.size
  }
  for (let iter = 0; iter < 8; iter++) {
    const down = iter % 2 === 0
    const seq = down ? ranks.map((_, r) => r) : ranks.map((_, r) => maxRank - r)
    for (const r of seq) {
      const keyed = ranks[r].map(u => [u, bary(u, down ? pred[u] : succ[u])])
      keyed.sort((a, b) => a[1] - b[1] || at[a[0]] - at[b[0]])
      ranks[r] = keyed.map(k => k[0])
      ranks[r].forEach((u, k) => { at[u] = k })
    }
  }

  const mainSize = (u) => vertical ? size.get(children[u]).h : size.get(children[u]).w
  const crossSize = (u) => vertical ? size.get(children[u]).w : size.get(children[u]).h
  const crossGap = vertical ? 4 : 2

  // gaps between ranks: room for routing channels and labels
  const gapAfter = new Array(maxRank + 1).fill(vertical ? 4 : 8)
  for (const [a, b, e] of pairs) {
    let u = idx.get(a), v = idx.get(b)
    let r0 = Math.min(rank[u], rank[v]), r1 = Math.max(rank[u], rank[v])
    if (r0 === r1) continue
    const ll = e.label ? Math.min(24, len(narrow(e.label))) : 0
    for (let r = r0; r < r1; r++) {
      if (vertical) gapAfter[r] = Math.max(gapAfter[r], ll ? 5 : 4)
      else gapAfter[r] = Math.max(gapAfter[r], ll ? ll + 6 : 8)
    }
  }
  const between = new Array(maxRank + 1).fill(0)
  for (const [u, v] of dag) for (let r = Math.min(rank[u], rank[v]); r < Math.max(rank[u], rank[v]); r++) between[r]++
  for (let r = 0; r <= maxRank; r++) gapAfter[r] += Math.min(vertical ? 3 : 4, Math.floor(between[r] / 4))

  const rankStart = []
  let m = 0
  for (let r = 0; r <= maxRank; r++) {
    rankStart.push(m)
    m += Math.max(...ranks[r].map(mainSize), 1) + gapAfter[r]
  }
  const totalMain = m - gapAfter[maxRank]

  // cross positions: pack, then pull toward neighbors' centers
  const cross = new Array(children.length).fill(0)
  for (const r of ranks) { let c = 0; for (const u of r) { cross[u] = c; c += crossSize(u) + crossGap } }
  const center = (u) => cross[u] + crossSize(u) / 2
  const settle = (r, want) => {
    // place in order, each as close to its wish as the previous allows
    let prevEnd = -Infinity
    for (const u of r) {
      const x = Math.max(Math.round(want(u) - crossSize(u) / 2), prevEnd === -Infinity ? -Infinity : prevEnd + crossGap)
      cross[u] = x
      prevEnd = x + crossSize(u)
    }
    // pull back right-to-left so the row is not lopsided
    let nextStart = Infinity
    for (let k = r.length - 1; k >= 0; k--) {
      const u = r[k]
      const ideal = Math.round(want(u) - crossSize(u) / 2)
      const limit = nextStart === Infinity ? Infinity : nextStart - crossGap - crossSize(u)
      if (cross[u] > ideal) cross[u] = Math.max(ideal, Math.min(cross[u], limit), k > 0 ? cross[r[k - 1]] + crossSize(r[k - 1]) + crossGap : -Infinity)
      cross[u] = Math.min(cross[u], limit)
      nextStart = cross[u]
    }
  }
  for (let iter = 0; iter < 4; iter++) {
    const down = iter % 2 === 0
    const seq = down ? ranks.map((_, r) => r).slice(1) : ranks.map((_, r) => maxRank - r).slice(1)
    for (const r of seq) {
      settle(ranks[r], (u) => {
        const nb = down ? pred[u] : succ[u]
        if (!nb.size) return center(u)
        let s = 0
        for (const v of nb) s += center(v)
        return s / nb.size
      })
    }
  }
  let minCross = Infinity
  for (let i = 0; i < children.length; i++) minCross = Math.min(minCross, cross[i])
  for (let i = 0; i < children.length; i++) cross[i] -= minCross

  for (let i = 0; i < children.length; i++) {
    const r = rank[i]
    const rankSize = Math.max(...ranks[r].map(mainSize))
    // center items of one rank on the rank's main axis
    let mainPos = rankStart[r] + Math.floor((rankSize - mainSize(i)) / 2)
    if (reverse) mainPos = totalMain - mainPos - mainSize(i)
    pos.set(children[i], vertical ? { x: cross[i], y: mainPos } : { x: mainPos, y: cross[i] })
  }
  return pos
}

// ---------- routing ----------

const UP = 0, DOWN = 1, LEFT = 2, RIGHT = 3
const DX = [0, 0, -1, 1], DY = [-1, 1, 0, 0]
const OUTWARD = { t: UP, b: DOWN, l: LEFT, r: RIGHT }
const INWARD = { t: DOWN, b: UP, l: RIGHT, r: LEFT }

function routeEdges(edges, abs, nodes, groups, W, H, vertical, type) {
  const blocked = new Uint8Array(W * H)
  const penalty = new Uint8Array(W * H)
  const hUse = new Uint8Array(W * H)
  const vUse = new Uint8Array(W * H)
  // which source/target bundle owns a used cell: edges of one bundle may share
  // track (a fan-out drawn as a tree) without the overlap penalty
  const own = { hs: new Int32Array(W * H), hd: new Int32Array(W * H), vs: new Int32Array(W * H), vd: new Int32Array(W * H) }
  const bundleIds = new Map()
  const bundle = (k) => { if (!bundleIds.has(k)) bundleIds.set(k, bundleIds.size + 1); return bundleIds.get(k) }
  const mark = (x, y, arr, v) => { if (x >= 0 && y >= 0 && x < W && y < H) arr[y * W + x] = Math.max(arr[y * W + x], v) }
  for (const n of nodes) {
    for (let y = n.y; y < n.y + n.h; y++) for (let x = n.x; x < n.x + n.w; x++) mark(x, y, blocked, 1)
    for (let x = n.x - 1; x <= n.x + n.w; x++) { mark(x, n.y - 1, penalty, 1); mark(x, n.y + n.h, penalty, 1) }
    for (let y = n.y; y < n.y + n.h; y++) { mark(n.x - 1, y, penalty, 1); mark(n.x + n.w, y, penalty, 1) }
  }
  for (const g of groups) {
    for (let x = g.x; x < g.x + g.w; x++) { mark(x, g.y, penalty, 3); mark(x, g.y + g.h - 1, penalty, 3) }
    for (let y = g.y; y < g.y + g.h; y++) { mark(g.x, y, penalty, 3); mark(g.x + g.w - 1, y, penalty, 3) }
    for (let x = g.x + 1; x < g.x + 4 + len(g.l); x++) mark(x, g.y, penalty, 40)
  }

  // choose sides
  const specs = []
  for (const e of edges) {
    if (e.style === 'invis') continue
    const A = abs.get(e.from), B = abs.get(e.to)
    if (!A || !B) continue
    if (contains(A, B) || contains(B, A)) continue
    let ss, ts
    const below = B.y >= A.y + A.h, above = B.y + B.h <= A.y
    const rightOf = B.x >= A.x + A.w, leftOf = B.x + B.w <= A.x
    if (vertical) {
      if (below && !(rightOf || leftOf) || (below && (B.y - (A.y + A.h)) >= 2)) { ss = 'b'; ts = 't' }
      else if (above && !(rightOf || leftOf) || (above && (A.y - (B.y + B.h)) >= 2)) { ss = 't'; ts = 'b' }
      else if (rightOf) { ss = 'r'; ts = 'l' } else if (leftOf) { ss = 'l'; ts = 'r' } else { ss = 'b'; ts = 't' }
    } else {
      if (rightOf && (B.x - (A.x + A.w)) >= 2) { ss = 'r'; ts = 'l' }
      else if (leftOf && (A.x - (B.x + B.w)) >= 2) { ss = 'l'; ts = 'r' }
      else if (below) { ss = 'b'; ts = 't' } else if (above) { ss = 't'; ts = 'b' } else { ss = 'r'; ts = 'l' }
    }
    specs.push({ e, A, B, ss, ts })
  }
  // spread ports along each side
  const sideLists = new Map()
  const addPort = (rect, id, side, spec, end, other) => {
    const key = id + ':' + side
    if (!sideLists.has(key)) sideLists.set(key, { rect, side, list: [] })
    sideLists.get(key).list.push({ spec, end, other })
  }
  for (const s of specs) {
    addPort(s.A, s.e.from, s.ss, s, 'src', s.B)
    addPort(s.B, s.e.to, s.ts, s, 'dst', s.A)
  }
  for (const { rect, side, list } of sideLists.values()) {
    const horiz = side === 't' || side === 'b'
    list.sort((a, b) => horiz ? (a.other.x + a.other.w / 2) - (b.other.x + b.other.w / 2) : (a.other.y + a.other.h / 2) - (b.other.y + b.other.h / 2))
    const L = horiz ? rect.w - 2 : rect.h - 2
    list.forEach((item, k) => {
      const off = 1 + Math.min(L - 1, Math.max(0, Math.round((k + 1) * L / (list.length + 1)) - (list.length === 1 ? 0 : 0)))
      let px, py
      if (side === 't') { px = rect.x + off; py = rect.y - 1 }
      else if (side === 'b') { px = rect.x + off; py = rect.y + rect.h }
      else if (side === 'l') { px = rect.x - 1; py = rect.y + off }
      else { px = rect.x + rect.w; py = rect.y + off }
      if (list.length === 1) {
        if (horiz) px = rect.x + Math.floor(rect.w / 2)
        else py = rect.y + Math.floor(rect.h / 2)
      }
      item.spec[item.end] = [px, py]
    })
  }
  // shortest first: they get the straight channels
  specs.sort((a, b) => manhattan(a.src, a.dst) - manhattan(b.src, b.dst))
  const out = []
  for (const s of specs) {
    const b = { src: bundle('S:' + s.e.from + ':' + s.ss), dst: bundle('T:' + s.e.to + ':' + s.ts) }
    let path = astar(s.src, s.dst, OUTWARD[s.ss], INWARD[s.ts], W, H, blocked, penalty, hUse, vUse, 14, own, b)
    if (!path) path = astar(s.src, s.dst, OUTWARD[s.ss], INWARD[s.ts], W, H, blocked, penalty, hUse, vUse, 1e9, own, b)
    if (!path) path = fallbackPath(s.src, s.dst, vertical)
    const claim = (arrS, arrD, k) => {
      arrS[k] = arrS[k] === 0 ? b.src : arrS[k] === b.src ? b.src : -1
      arrD[k] = arrD[k] === 0 ? b.dst : arrD[k] === b.dst ? b.dst : -1
    }
    for (let i = 1; i < path.length; i++) {
      const [x0, y0] = path[i - 1], [x1, y1] = path[i]
      const k = y1 * W + x1, k0 = y0 * W + x0
      if (y0 === y1) { hUse[k] = Math.min(255, hUse[k] + 1); hUse[k0] = Math.min(255, hUse[k0] + 1); claim(own.hs, own.hd, k); claim(own.hs, own.hd, k0) }
      else { vUse[k] = Math.min(255, vUse[k] + 1); vUse[k0] = Math.min(255, vUse[k0] + 1); claim(own.vs, own.vd, k); claim(own.vs, own.vd, k0) }
    }
    const pts = compress(path)
    const e = s.e
    let label = e.label ? narrow(e.label).replace(/\n/g, ' ') : ''
    if (type === 'c4' && e.tech) {
      const withTech = label ? label + ' [' + narrow(e.tech) + ']' : '[' + narrow(e.tech) + ']'
      label = len(withTech) <= 28 || !label ? withTech : label
    }
    out.push({ f: e.from, t: e.to, p: pts.flat(), s: e.style, hd: e.head ?? 'arrow', tl: e.tail ?? 'none', l: truncate(label, 28), ss: s.ss, ts: s.ts })
  }
  placeLabels(out, nodes, groups, W, H)
  return out
}

const contains = (o, i) => i.x >= o.x && i.y >= o.y && i.x + i.w <= o.x + o.w && i.y + i.h <= o.y + o.h
const manhattan = (a, b) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1])

function astar(src, dst, startDir, endDir, W, H, blocked, penalty, hUse, vUse, slack, own, b) {
  const [sx, sy] = src, [tx, ty] = dst
  if (sx < 0 || sy < 0 || sx >= W || sy >= H || tx < 0 || ty < 0 || tx >= W || ty >= H) return null
  const x0 = Math.max(0, Math.min(sx, tx) - slack), x1 = Math.min(W - 1, Math.max(sx, tx) + slack)
  const y0 = Math.max(0, Math.min(sy, ty) - slack), y1 = Math.min(H - 1, Math.max(sy, ty) + slack)
  const N = W * H * 4
  const g = new Float64Array(N).fill(Infinity)
  const from = new Int32Array(N).fill(-1)
  const heap = new MinHeap()
  const s0 = (sy * W + sx) * 4 + startDir
  g[s0] = 0
  heap.push(s0, manhattan(src, dst))
  let found = -1
  let guard = 0
  while (heap.size) {
    const cur = heap.pop()
    if (++guard > 400000) break
    const dir = cur & 3
    const cell = cur >> 2
    const x = cell % W, y = (cell - x) / W
    if (x === tx && y === ty) { found = cur; break }
    const gc = g[cur]
    for (let nd = 0; nd < 4; nd++) {
      if ((dir ^ nd) === 1 && (dir >> 1) === (nd >> 1)) continue // no reversing
      const nx = x + DX[nd], ny = y + DY[nd]
      if (nx < x0 || ny < y0 || nx > x1 || ny > y1) continue
      const nc = ny * W + nx
      if (blocked[nc] && !(nx === tx && ny === ty)) continue
      if (nx === tx && ny === ty && nd !== endDir) {
        // arriving sideways: allowed only from the cell straight out from the port
        continue
      }
      let cost = 1 + penalty[nc]
      if (nd !== dir) cost += 4
      const horiz = nd === LEFT || nd === RIGHT
      if (horiz) {
        if (hUse[nc]) cost += (own.hs[nc] === b.src || own.hd[nc] === b.dst) ? 0 : 8
        if (vUse[nc]) cost += 2
      } else {
        if (vUse[nc]) cost += (own.vs[nc] === b.src || own.vd[nc] === b.dst) ? 0 : 8
        if (hUse[nc]) cost += 2
      }
      const ns = nc * 4 + nd
      const ng = gc + cost
      if (ng < g[ns]) {
        g[ns] = ng
        from[ns] = cur
        heap.push(ns, ng + Math.abs(nx - tx) + Math.abs(ny - ty))
      }
    }
  }
  if (found < 0) return null
  const path = []
  for (let s = found; s >= 0; s = from[s]) {
    const cell = s >> 2
    path.push([cell % W, Math.floor(cell / W)])
  }
  path.reverse()
  return path
}

function fallbackPath(a, b, vertical) {
  const [x0, y0] = a, [x1, y1] = b
  const out = [[x0, y0]]
  if (vertical) {
    const my = Math.round((y0 + y1) / 2)
    out.push([x0, my], [x1, my])
  } else {
    const mx = Math.round((x0 + x1) / 2)
    out.push([mx, y0], [mx, y1])
  }
  out.push([x1, y1])
  // expand to unit steps
  const cells = [out[0]]
  for (let i = 1; i < out.length; i++) {
    let [cx, cy] = cells[cells.length - 1]
    const [nx, ny] = out[i]
    while (cx !== nx || cy !== ny) { cx += Math.sign(nx - cx); if (cx === nx) cy += Math.sign(ny - cy); cells.push([cx, cy]) }
  }
  return cells
}

function compress(path) {
  if (path.length <= 2) return path.length === 1 ? [path[0], path[0]] : path
  const out = [path[0]]
  for (let i = 1; i < path.length - 1; i++) {
    const [ax, ay] = out[out.length - 1], [bx, by] = path[i], [cx, cy] = path[i + 1]
    const collinear = (ax === bx && bx === cx) || (ay === by && by === cy)
    if (!collinear) out.push(path[i])
  }
  out.push(path[path.length - 1])
  return out
}

function placeLabels(edges, nodes, groups, W, H) {
  // 2: hard (nodes, titles, labels); 1: soft (edge lines, group borders)
  const taken = new Uint8Array(W * H)
  const set = (x, y, v) => { if (x >= 0 && y >= 0 && x < W && y < H) taken[y * W + x] = Math.max(taken[y * W + x], v) }
  for (const n of nodes) for (let y = n.y; y < n.y + n.h; y++) for (let x = n.x; x < n.x + n.w; x++) set(x, y, 2)
  for (const g of groups) {
    for (let x = g.x; x < g.x + 4 + len(g.l); x++) set(x, g.y, 2)
    for (let x = g.x; x < g.x + g.w; x++) { set(x, g.y, 1); set(x, g.y + g.h - 1, 1) }
    for (let y = g.y; y < g.y + g.h; y++) { set(g.x, y, 1); set(g.x + g.w - 1, y, 1) }
  }
  for (const e of edges) for (let i = 0; i + 3 < e.p.length; i += 2) {
    let x = e.p[i], y = e.p[i + 1]
    const x1 = e.p[i + 2], y1 = e.p[i + 3]
    set(x, y, 1)
    while (x !== x1 || y !== y1) { x += Math.sign(x1 - x); y += Math.sign(y1 - y); set(x, y, 1) }
  }
  let limit = 1
  const free = (x, y, w) => {
    if (y < 0 || y >= H || x < 0 || x + w > W) return false
    for (let i = 0; i < w; i++) if (taken[y * W + x + i] >= limit) return false
    return true
  }
  const take = (x, y, w) => { for (let i = -1; i <= w; i++) if (x + i >= 0 && x + i < W) taken[y * W + x + i] = 2 }
  for (const e of edges) {
    if (!e.l) continue
    for (limit = 1; limit <= 2 && e.lx == null; limit++) placeOne(e)
  }
  function placeOne(e) {
    const w = len(e.l)
    const segs = []
    for (let i = 0; i + 3 < e.p.length; i += 2) segs.push([e.p[i], e.p[i + 1], e.p[i + 2], e.p[i + 3]])
    segs.sort((a, b) => (Math.abs(b[0] - b[2]) + Math.abs(b[1] - b[3])) - (Math.abs(a[0] - a[2]) + Math.abs(a[1] - a[3])))
    let placed = null
    for (const [x0, y0, x1, y1] of segs) {
      if (y0 === y1) {
        const lo = Math.min(x0, x1), hi = Math.max(x0, x1)
        const mid = Math.round((lo + hi) / 2)
        const cands = []
        for (let d = 0; d <= Math.max(2, hi - lo); d++) cands.push(mid - Math.floor(w / 2) + d, mid - Math.floor(w / 2) - d)
        for (const x of cands) {
          for (const y of [y0 - 1, y0 + 1, y0]) if (free(x, y, w)) { placed = [x, y]; break }
          if (placed) break
        }
      } else {
        const lo = Math.min(y0, y1), hi = Math.max(y0, y1)
        const mid = Math.round((lo + hi) / 2)
        for (let d = 0; d <= Math.max(1, hi - lo) && !placed; d++) {
          for (const y of [mid + d, mid - d]) {
            if (y <= lo || y >= hi) continue
            for (const x of [x0 + 2, x0 - w - 1, x0 - Math.floor(w / 2)]) if (free(x, y, w)) { placed = [x, y]; break }
            if (placed) break
          }
        }
      }
      if (placed) break
    }
    if (!placed) {
      // anywhere near the source end
      const [sx, sy] = [e.p[0], e.p[1]]
      for (let r = 1; r < 8 && !placed; r++) for (const [x, y] of [[sx + 2, sy + r], [sx - w - 1, sy + r], [sx + 2, sy - r], [sx - w - 1, sy - r]]) if (free(x, y, w)) { placed = [x, y]; break }
    }
    if (placed) { e.lx = placed[0]; e.ly = placed[1]; take(placed[0], placed[1], w) }
  }
}

class MinHeap {
  constructor() { this.k = []; this.p = [] }
  get size() { return this.k.length }
  push(key, pri) {
    const k = this.k, p = this.p
    let i = k.length
    k.push(key); p.push(pri)
    while (i > 0) {
      const j = (i - 1) >> 1
      if (p[j] <= pri) break
      k[i] = k[j]; p[i] = p[j]; i = j
    }
    k[i] = key; p[i] = pri
  }
  pop() {
    const k = this.k, p = this.p
    const top = k[0]
    const lk = k.pop(), lp = p.pop()
    if (k.length) {
      let i = 0
      const n = k.length
      for (;;) {
        let c = 2 * i + 1
        if (c >= n) break
        if (c + 1 < n && p[c + 1] < p[c]) c++
        if (p[c] >= lp) break
        k[i] = k[c]; p[i] = p[c]; i = c
      }
      k[i] = lk; p[i] = lp
    }
    return top
  }
}

// ---------- sequence layout ----------

function layoutSequence(d) {
  const parts = d.participants
  const nodes = [], edges = [], groups = [], notes = []
  if (!parts.length) return { w: 1, h: 1, kind: 'sequence', nodes, groups, edges }
  const boxW = parts.map(p => Math.max(len(narrow(p.label)) + (p.kind === 'actor' ? 2 : 0), 6) + 4)
  const idx = new Map(parts.map((p, i) => [p.id, i]))
  // required center distances between participants
  const need = parts.map(() => 0)
  const center = new Array(parts.length).fill(0)
  let c = 2 + Math.floor(boxW[0] / 2)
  for (let i = 0; i < parts.length; i++) {
    if (i > 0) c += Math.ceil(boxW[i - 1] / 2) + Math.ceil(boxW[i] / 2) + 4
    center[i] = c
  }
  const constraints = []
  for (const it of d.items) {
    if (it.t === 'msg') {
      const a = idx.get(it.from), b = idx.get(it.to)
      const lw = len(narrow(it.label)) + (d.autonumber ? 4 : 0)
      if (a === b) constraints.push([a, a + 1, Math.min(lw, 40) + 6])
      else constraints.push([Math.min(a, b), Math.max(a, b), Math.min(lw, 48) + 6])
    } else if (it.t === 'note') {
      const ids = it.over.map(id => idx.get(id)).filter(i => i != null)
      const lw = Math.min(30, len(narrow(it.text))) + 4
      if (it.side === 'right of') constraints.push([ids[0], ids[0] + 1, lw + 4])
      else if (it.side === 'left of') constraints.push([ids[0] - 1, ids[0], lw + 4])
    }
  }
  for (let pass = 0; pass < 3; pass++) {
    constraints.sort((x, y) => (x[1] - x[0]) - (y[1] - y[0]))
    for (const [a, b, dist] of constraints) {
      if (a < 0 || b >= parts.length) continue
      const gap = center[b] - center[a]
      if (gap < dist) for (let i = b; i < parts.length; i++) center[i] += dist - gap
    }
  }
  const lastRight = center[parts.length - 1] + Math.ceil(boxW[parts.length - 1] / 2)
  let rightEdge = lastRight
  const top = 1
  const boxH = 3
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]
    nodes.push({ id: p.id, x: center[i] - Math.floor(boxW[i] / 2), y: top, w: boxW[i], h: boxH, lines: [[(p.kind === 'actor' ? '☺ ' : '') + truncate(narrow(p.label), boxW[i] - 4 - (p.kind === 'actor' ? 2 : 0)), 'title', 'c']], sep: [], b: seqBorder(p.kind), k: p.kind === 'actor' ? 'person' : p.kind, ext: false, rim: 0 })
  }
  let y = top + boxH + 1
  let num = 0
  const frameStack = []
  const involved = (frame, i) => { frame.lo = Math.min(frame.lo, i); frame.hi = Math.max(frame.hi, i) }
  for (const it of d.items) {
    if (it.t === 'start') {
      frameStack.push({ kind: it.kind, label: it.label, y0: y, lo: Infinity, hi: -Infinity, dividers: [] })
      y += 2
    } else if (it.t === 'else') {
      const f = frameStack[frameStack.length - 1]
      if (f) { f.dividers.push({ y, label: it.label }); y += 2 }
    } else if (it.t === 'end') {
      const f = frameStack.pop()
      if (!f) continue
      if (f.lo === Infinity) { f.lo = 0; f.hi = 0 }
      for (const outer of frameStack) { involved(outer, f.lo); involved(outer, f.hi) }
      const x0 = center[f.lo] - Math.floor(boxW[f.lo] / 2) - 2 - frameStack.length
      const x1 = center[f.hi] + Math.ceil(boxW[f.hi] / 2) + 2 + frameStack.length
      groups.push({ id: 'frame' + groups.length, x: Math.max(0, x0), y: f.y0, w: x1 - Math.max(0, x0), h: y - f.y0 + 1, l: f.kind + (f.label ? ': ' + narrow(f.label) : ''), d: frameStack.length, k: 'frame', div: f.dividers.map(v => ({ y: v.y, l: v.label ? '[' + narrow(v.label) + ']' : '' })) })
      rightEdge = Math.max(rightEdge, x1 + 1)
      y += 2
    } else if (it.t === 'msg') {
      const a = idx.get(it.from), b = idx.get(it.to)
      for (const f of frameStack) { involved(f, a); involved(f, b) }
      num++
      const label = (d.autonumber ? num + '. ' : '') + narrow(it.label)
      if (a === b) {
        const x0 = center[a] + 1, x1 = center[a] + 5
        edges.push({ f: it.from, t: it.to, p: [x0, y, x1, y, x1, y + 1, x0, y + 1], s: it.style, hd: it.head, tl: 'none', l: truncate(label, 40), lx: x1 + 2, ly: y, seq: 1 })
        rightEdge = Math.max(rightEdge, x1 + 3 + Math.min(40, len(label)))
        y += 3
      } else {
        const dirR = b > a
        const x0 = center[a] + (dirR ? 1 : -1), x1 = center[b] + (dirR ? -1 : 1)
        const lw = Math.min(len(label), Math.abs(x1 - x0) - 2)
        const lx = Math.min(x0, x1) + Math.max(1, Math.floor((Math.abs(x1 - x0) - lw) / 2))
        edges.push({ f: it.from, t: it.to, p: [x0, y + 1, x1, y + 1], s: it.style, hd: it.head, tl: it.tail ?? 'none', l: truncate(label, Math.max(4, Math.abs(x1 - x0) - 2)), lx, ly: y, seq: 1 })
        y += 3
      }
    } else if (it.t === 'note') {
      const ids = it.over.map(id => idx.get(id)).filter(i => i != null)
      if (!ids.length) continue
      for (const f of frameStack) for (const i of ids) involved(f, i)
      const lines = wrap(it.text, 28, 4)
      const w = Math.max(...lines.map(len), 4) + 4
      let x
      if (it.side === 'right of') x = center[ids[0]] + 2
      else if (it.side === 'left of') x = center[ids[0]] - 2 - w
      else {
        const lo = Math.min(...ids), hi = Math.max(...ids)
        const mid = Math.round((center[lo] + center[hi]) / 2)
        const span = center[hi] - center[lo] + 8
        const ww = Math.max(w, span)
        x = mid - Math.floor(ww / 2)
        notes.push({ id: 'note' + notes.length, x, y, w: ww, h: lines.length + 2, lines: lines.map(l => [l, 'note', 'l']), sep: [], b: 'note', k: 'note', ext: false, rim: 0 })
        rightEdge = Math.max(rightEdge, x + ww + 1)
        y += lines.length + 3
        continue
      }
      notes.push({ id: 'note' + notes.length, x: Math.max(0, x), y, w, h: lines.length + 2, lines: lines.map(l => [l, 'note', 'l']), sep: [], b: 'note', k: 'note', ext: false, rim: 0 })
      rightEdge = Math.max(rightEdge, x + w + 1)
      y += lines.length + 3
    }
  }
  const bottomY = y + 1
  // lifelines and mirrored participant boxes
  const lifelines = []
  for (let i = 0; i < parts.length; i++) {
    lifelines.push({ f: parts[i].id, t: parts[i].id, p: [center[i], top + boxH, center[i], bottomY - 1], s: 'life', hd: 'none', tl: 'none', l: '' })
    const n = nodes[i]
    nodes.push({ ...n, id: n.id + '~bottom', y: bottomY, mirror: n.id })
  }
  const W = Math.max(rightEdge, ...nodes.map(n => n.x + n.w), ...notes.map(n => n.x + n.w)) + 2
  const H = bottomY + boxH + 1
  return { w: W, h: H, kind: 'sequence', nodes: [...nodes, ...notes], groups, edges: [...lifelines, ...edges] }
}

function seqBorder(kind) {
  if (kind === 'actor') return 'round'
  if (kind === 'database') return 'db'
  if (kind === 'queue' || kind === 'collections') return 'queue'
  if (kind === 'boundary' || kind === 'control' || kind === 'entity') return 'round'
  return 'single'
}
