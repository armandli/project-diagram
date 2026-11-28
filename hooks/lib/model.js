// Layer set: parse every layer, link layers into a drill-down tree, give each
// element a hue that means the same thing on every layer. Pure.
//
// input:  [{ id, title, file, text, parent?: { layer, node }, sources? }]
// output: { layers: Layer[], byId, roots }
//   Layer { id, title, file, diagram, level, parent, children: [], childOf: { nodeId: [layerId] } }

import { parseMermaid } from './parse.js'

const C4_LEVEL = { context: 0, container: 1, component: 2, dynamic: 3, deployment: 3 }
export function levelOf(d) {
  if (d.type === 'c4') return C4_LEVEL[d.level] ?? 1
  if (d.type === 'flowchart') return 2.5
  if (d.type === 'class') return 3
  if (d.type === 'sequence') return 3.5
  return 9
}

export const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '')

const graphNodes = (d) => d.type === 'sequence' ? d.participants.map(p => ({ id: p.id, label: p.label })) : (d.nodes ?? [])
const topGroups = (d) => d.type === 'sequence' ? [] : (d.groups ?? []).filter(g => !g.parent)

export function buildLayers(inputs) {
  const layers = inputs.map((inp, i) => {
    const diagram = parseMermaid(inp.text)
    return {
      id: inp.id, order: i, file: inp.file ?? '', sources: inp.sources ?? {},
      title: inp.title || diagram.title || defaultTitle(diagram, inp.file),
      diagram, level: levelOf(diagram), parent: inp.parent ?? null, explicitParent: Boolean(inp.parent),
      children: [], childOf: {},
    }
  }).filter(l => l.diagram.type !== 'unsupported' && l.diagram.type !== 'empty')
  const byId = new Map(layers.map(l => [l.id, l]))

  // infer parents where none was given
  for (const L of layers) {
    if (L.parent) {
      if (!byId.has(L.parent.layer)) L.parent = null
      continue
    }
    let best = null
    for (const M of layers) {
      if (M === L || M.level >= L.level) continue
      if (isAncestor(byId, L, M)) continue
      for (const n of graphNodes(M.diagram)) {
        const keys = [norm(n.id), norm(n.label)].filter(k => k.length >= 3)
        if (!keys.length) continue
        let score = 0
        for (const g of topGroups(L.diagram)) if (keys.includes(norm(g.id)) || keys.includes(norm(g.label))) score += 3
        const t = norm(L.title)
        if (keys.some(k => t.includes(k))) score += 2
        const base = norm((L.file.split('/').pop() ?? '').replace(/\.[^.]+$/, '').replace(/#\d+$/, ''))
        if (base && keys.some(k => base.includes(k) || (base.length >= 4 && k.includes(base)))) score += 2
        if (score < 2) continue
        const s = score * 10 - (L.level - M.level)
        if (!best || s > best.s) best = { s, layer: M.id, node: n.id }
      }
    }
    if (best) L.parent = { layer: best.layer, node: best.node }
  }
  for (const L of layers) if (L.parent) {
    const P = byId.get(L.parent.layer)
    if (!P) { L.parent = null; continue }
    P.children.push(L.id)
    ;(P.childOf[L.parent.node] ??= []).push(L.id)
  }
  const roots = layers.filter(l => !l.parent).sort((a, b) => a.level - b.level || a.order - b.order).map(l => l.id)
  assignHues(layers, byId, roots)
  return { layers, byId, roots }
}

function isAncestor(byId, L, M) {
  // would making M the parent of L create a cycle (L already above M)?
  let p = M.parent
  const seen = new Set()
  while (p && !seen.has(p.layer)) {
    if (p.layer === L.id) return true
    seen.add(p.layer)
    p = byId.get(p.layer)?.parent
  }
  return false
}

function defaultTitle(d, file) {
  const base = (file ?? '').split('/').pop()?.replace(/\.(mmd|mermaid|md)(#\d+)?$/, '') ?? ''
  const kind = d.type === 'c4' ? 'C4 ' + (d.level ?? '') : d.type
  return base ? base + ' (' + kind + ')' : kind
}

// Hue rules (see README "Color"):
// - an element that is a module somewhere (root layer element, or it has a
//   drill-down layer) has its own identity hue, the same on every layer;
// - a boundary/subgraph takes the hue of the upper-layer element it stands for;
// - a leaf element below the root takes the hue of the module it belongs to:
//   its enclosing boundary, else the layer's parent element;
// - external systems are gray, people a fixed person tint (-1 / -2).
function assignHues(layers, byId, roots) {
  const identity = new Map()
  let next = 0
  const newHue = (key) => {
    if (key && identity.has(key)) return identity.get(key)
    const h = next++
    if (key) identity.set(key, h)
    return h
  }
  const keyOf = (x) => norm(x.label) || norm(x.id)
  const visitOrder = []
  const queue = [...roots]
  const seen = new Set()
  while (queue.length) {
    const id = queue.shift()
    if (seen.has(id)) continue
    seen.add(id)
    const L = byId.get(id)
    if (!L) continue
    visitOrder.push(L)
    queue.push(...L.children)
  }
  for (const L of layers) if (!seen.has(L.id)) visitOrder.push(L)

  for (const L of visitOrder) {
    const d = L.diagram
    const isRoot = !L.parent
    let parentHue = null
    if (L.parent) {
      const P = byId.get(L.parent.layer)
      const pn = P && nodeById(P.diagram, L.parent.node)
      if (pn && pn.hue != null && pn.hue >= 0) parentHue = pn.hue
    }
    if (d.type === 'sequence') {
      for (const p of d.participants) {
        const k = keyOf(p)
        p.hue = p.kind === 'actor' ? -2 : identity.has(k) ? identity.get(k) : parentHue ?? newHue(k)
      }
      continue
    }
    const gHue = new Map()
    const groups = d.groups ?? []
    const tops = groups.filter(g => !g.parent)
    for (const g of groups.filter(g => !g.parent)) {
      const k = keyOf(g)
      if (identity.has(k)) gHue.set(g.id, identity.get(k))
      else if (parentHue != null && (tops.length === 1 || k === keyOf(nodeById(byId.get(L.parent.layer).diagram, L.parent.node) ?? {}))) gHue.set(g.id, parentHue)
      else gHue.set(g.id, newHue(k))
    }
    const topOf = (gid) => { let g = groups.find(x => x.id === gid); while (g && g.parent) g = groups.find(x => x.id === g.parent); return g }
    for (const g of groups) g.hue = gHue.get(topOf(g.id)?.id) ?? parentHue ?? 0
    for (const n of d.nodes ?? []) {
      const k = keyOf(n)
      const hasChild = Boolean(L.childOf[n.id]?.length)
      if (n.ext) n.hue = -1
      else if (n.kind === 'person') n.hue = -2
      else if (identity.has(k)) n.hue = identity.get(k)
      else if (isRoot || hasChild) n.hue = newHue(k)
      else if (n.group && gHue.has(topOf(n.group)?.id)) n.hue = gHue.get(topOf(n.group).id)
      else if (parentHue != null) n.hue = parentHue
      else n.hue = newHue(k)
      if (hasChild && !identity.has(k)) identity.set(k, n.hue)
    }
  }
}

export function nodeById(d, id) {
  if (!d) return null
  if (d.type === 'sequence') return d.participants.find(p => p.id === id) ?? null
  return (d.nodes ?? []).find(n => n.id === id) ?? null
}

// Copy hues and drill-down marks from the model onto a laid-out scene.
export function decorateScene(scene, layer) {
  const d = layer.diagram
  const nodeHue = new Map()
  if (d.type === 'sequence') for (const p of d.participants) nodeHue.set(p.id, p.hue)
  else for (const n of d.nodes) nodeHue.set(n.id, n.hue)
  const groupHue = new Map((d.groups ?? []).map(g => [g.id, g.hue]))
  const nodes = scene.nodes.map(n => {
    const id = n.mirror ?? n.id
    const hue = n.k === 'note' ? -1 : nodeHue.get(id) ?? 0
    const child = layer.childOf[id]?.[0]
    return child ? { ...n, hue, child } : { ...n, hue }
  })
  const groups = scene.groups.map(g => ({ ...g, hue: groupHue.get(g.id) ?? -1 }))
  return { ...scene, nodes, groups }
}

// Short text description of one layer for the model (Ask box).
export function describeLayer(layer, text) {
  const d = layer.diagram
  const lines = ['## Layer "' + layer.title + '" (' + d.type + (d.level ? ' ' + d.level : '') + ', id ' + layer.id + ')']
  if (layer.parent) lines.push('Drill-down of node "' + layer.parent.node + '" in layer ' + layer.parent.layer)
  if (layer.file) lines.push('Source: ' + layer.file)
  lines.push('```mermaid', String(text ?? '').trim().slice(0, 6000), '```')
  return lines.join('\n')
}
