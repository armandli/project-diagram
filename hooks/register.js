// project-diagram: a fullscreen-friendly, natively drawn architecture viewer.
//
//   /diagram            open the viewer pane for this session's project
//   /diagram wide       draw the viewer full width in the transcript instead
//   /diagram generate   have Claude map the project into layered diagrams
//   /diagram reload     re-read diagrams from disk
//   /diagram close      close the pane
//
// Sources: <cwd>/.claude/project-diagram/index.json (+ layers/*.mmd), written by
// the write_layer tool; otherwise mermaid found in the project's files
// (*.mmd, *.mermaid, ```mermaid blocks in Markdown). Layouts are cached in
// <cwd>/.claude/project-diagram/layout-cache.json.

import { buildLayers, decorateScene, describeLayer, nodeById, norm } from './lib/model.js'
import { layoutDiagram, LAYOUT_VERSION } from './lib/layout.js'
import { parseMermaid } from './lib/parse.js'
import { rasterize, viewportRuns, rasterToText } from './lib/canvas.js'
import { truncate, narrow, wrap } from './lib/text.js'

const PANE = 'diagram'
const PLACED = 'diagram-wide'
const PLUGIN = 'project-diagram'
const TOOL = 'mcp__project-diagram__write_layer'
const DIR = '.claude/project-diagram'
const SKIP_DIRS = /(^|\/)(node_modules|\.git|\.claude|dist|build|out|target|vendor|\.venv|venv|__pycache__|\.next|coverage)(\/|$)/

// ---------- module state ----------

let project = { cwd: '', loaded: false, loading: false, error: '', model: null, texts: new Map(), source: 'none', scanned: 0, skipped: [], files: null }
let view = { layerId: null, sel: null, cmdN: 0, cmd: { n: 0 }, history: [], expandAnswer: false, wide: false }
let ask = { busy: false, q: '', a: '', err: '', draft: '', history: [], stop: null, scroll: 0 }
let layoutCache = { dirty: false, entries: {} }
const sceneMemo = new Map()
const sceneSizes = new Map() // scenes too big for Client props fall back to hook drawing

// ---------- helpers (pure) ----------

function hash(s) {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0 }
  return h.toString(36)
}

// Markdown answer → wrapped display lines: [{ t, bold, dim, code }]
function answerLines(md, width) {
  const out = []
  let inCode = false
  for (const raw of String(md ?? '').split('\n')) {
    if (/^\s*```/.test(raw)) { inCode = !inCode; continue }
    if (inCode) { out.push({ t: truncate(narrow(raw), width), code: true }); continue }
    let line = raw.replace(/\*\*(.+?)\*\*/g, '$1').replace(/__(.+?)__/g, '$1').replace(/`([^`]+)`/g, '$1').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    const head = /^\s*#{1,6}\s+(.*)$/.exec(line)
    if (head) { out.push({ t: '', dim: true }); for (const w of wrap(head[1], width)) out.push({ t: w, bold: true }); continue }
    const dim = /^_.*_$/.test(line.trim())
    if (dim) line = line.trim().slice(1, -1)
    const bullet = /^(\s*(?:[-*+]|\d+[.)])\s+)(.*)$/.exec(line)
    if (bullet) {
      const lead = bullet[1].replace(/[*+]/, '•').replace(/^(\s*)-/, '$1•')
      const pad = ' '.repeat(Array.from(lead).length)
      wrap(bullet[2], Math.max(8, width - pad.length)).forEach((w, i) => out.push({ t: (i ? pad : lead) + w }))
      continue
    }
    if (!line.trim()) { if (out.length && out[out.length - 1].t !== '') out.push({ t: '' }); continue }
    for (const w of wrap(line, width)) out.push({ t: w, dim })
  }
  while (out.length && out[out.length - 1].t === '') out.pop()
  return out
}

const safeId = (s) => String(s).replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'layer'

function extractMermaidBlocks(path, text) {
  const out = []
  if (/\.(mmd|mermaid)$/i.test(path)) {
    out.push({ id: safeId(path), file: path, text, title: '' })
    return out
  }
  const re = /^[ \t]*(```|~~~)[ \t]*mermaid[^\n]*\n([\s\S]*?)^[ \t]*\1[ \t]*$/gm
  let m, k = 0
  while ((m = re.exec(text))) {
    k++
    const before = text.slice(0, m.index)
    const heads = [...before.matchAll(/^#{1,6}[ \t]+(.+?)[ \t]*#*$/gm)]
    const title = heads.length ? heads[heads.length - 1][1].replace(/[*_`]/g, '').trim() : ''
    out.push({ id: safeId(path + '-' + k), file: path + '#' + k, text: m[2], title })
  }
  return out
}

function resolveParentHints(inputs) {
  // `%% parent: <layer id or title> / <node id>` inside a block
  for (const inp of inputs) {
    if (inp.parent) continue
    const m = /%%\s*parent\s*:\s*(.+?)\s*[\/#>]\s*([\w.~-]+)\s*$/m.exec(inp.text)
    if (!m) continue
    const want = norm(m[1])
    const target = inputs.find(o => o !== inp && (norm(o.id) === want || norm(o.title) === want || norm(o.file) === want))
    if (target) inp.parent = { layer: target.id, node: m[2] }
  }
  return inputs
}

function treeOrder(model) {
  const out = []
  const walk = (id, depth) => {
    const L = model.byId.get(id)
    if (!L || out.some(o => o.id === id)) return
    out.push({ id, depth, title: L.title })
    for (const c of L.children) walk(c, depth + 1)
  }
  for (const r of model.roots) walk(r, 0)
  for (const L of model.layers) if (!out.some(o => o.id === L.id)) out.push({ id: L.id, depth: 0, title: L.title })
  return out
}

function pathTo(model, id) {
  const out = []
  let L = model.byId.get(id)
  const seen = new Set()
  while (L && !seen.has(L.id)) { out.unshift(L); seen.add(L.id); L = L.parent ? model.byId.get(L.parent.layer) : null }
  return out
}

function navList(model, current) {
  const all = treeOrder(model)
  if (all.length <= 9) return all
  const keep = new Set(pathTo(model, current).map(l => l.id))
  const cur = model.byId.get(current)
  for (const c of cur?.children ?? []) keep.add(c)
  if (cur?.parent) for (const s of model.byId.get(cur.parent.layer)?.children ?? []) keep.add(s)
  for (const r of model.roots) keep.add(r)
  return all.filter(o => keep.has(o.id)).slice(0, 9)
}

function sceneFor(layer) {
  const text = project.texts.get(layer.id) ?? ''
  const key = hash(LAYOUT_VERSION + ':' + layer.diagram.type + ':' + text)
  const memoKey = key + ':' + layer.id + ':' + JSON.stringify(layer.childOf)
  if (sceneMemo.has(memoKey)) return { scene: sceneMemo.get(memoKey), key: memoKey }
  let scene = layoutCache.entries[key]
  if (!scene) {
    scene = layoutDiagram(layer.diagram)
    layoutCache.entries[key] = scene
    layoutCache.dirty = true
  }
  const decorated = decorateScene(scene, layer)
  if (sceneMemo.size > 64) sceneMemo.delete(sceneMemo.keys().next().value)
  sceneMemo.set(memoKey, decorated)
  return { scene: decorated, key: memoKey }
}

function nodeInfo(layer, id) {
  if (!layer || !id) return null
  const n = nodeById(layer.diagram, id)
  if (!n) return null
  const bits = []
  if (n.stereo && layer.diagram.type !== 'c4') bits.push('«' + n.stereo + '»')
  if (layer.diagram.type === 'c4') bits.push('«' + (n.level ?? n.kind) + (n.ext ? ', external' : '') + '»')
  if (n.tech) bits.push('[' + n.tech + ']')
  if (n.desc) bits.push(n.desc)
  if (n.sections) bits.push(n.sections[0].length + ' fields, ' + n.sections[1].length + ' methods')
  return { id, label: n.label ?? id, detail: bits.join(' '), hue: n.hue, children: layer.childOf[id] ?? [] }
}

// ---------- loading ($) ----------

async function readJson($, path) {
  try {
    if (!(await $.fs.exists(path))) return null
    return JSON.parse(await $.fs.read(path))
  } catch { return null }
}

async function listProjectFiles($, cwd) {
  try {
    const r = await $.process.run(['git', 'ls-files', '-co', '--exclude-standard'], { cwd, timeoutMs: 15000 })
    if (r.exitCode === 0) return r.stdout.split('\n').filter(Boolean)
  } catch {}
  // no git: walk a few levels
  const out = []
  const walk = async (rel, depth) => {
    if (depth > 5 || out.length > 4000) return
    let entries = []
    try { entries = await $.fs.list(rel ? cwd + '/' + rel : cwd) } catch { return }
    for (const en of entries) {
      const p = rel ? rel + '/' + en.name : en.name
      if (en.kind === 'directory') { if (!SKIP_DIRS.test(p + '/')) await walk(p, depth + 1) }
      else if (en.kind === 'file') out.push(p)
    }
  }
  await walk('', 0)
  return out
}

async function discover($, cwd) {
  const files = await listProjectFiles($, cwd)
  project.files = files
  const candidates = files.filter(f => !SKIP_DIRS.test(f) && /\.(mmd|mermaid|md|markdown|mdx)$/i.test(f)).slice(0, 600)
  const inputs = []
  for (const f of candidates) {
    let text
    try {
      const st = await $.fs.stat(cwd + '/' + f)
      if (st.size > 1_000_000) continue
      text = await $.fs.read(cwd + '/' + f)
    } catch { continue }
    if (!/\.(mmd|mermaid)$/i.test(f) && !/mermaid/.test(text)) continue
    inputs.push(...extractMermaidBlocks(f, text))
  }
  project.scanned = candidates.length
  return inputs
}

async function loadProject($) {
  if (project.loading) return
  project.loading = true
  project.error = ''
  $.ui.invalidate('ui.render')
  try {
    const cwd = await $.session.cwd()
    project.cwd = cwd
    const index = await readJson($, cwd + '/' + DIR + '/index.json')
    let inputs = []
    if (index && Array.isArray(index.layers) && index.layers.length) {
      for (const l of index.layers) {
        try {
          const text = await $.fs.read(cwd + '/' + DIR + '/layers/' + safeId(l.id) + '.mmd')
          inputs.push({ id: l.id, title: l.title, file: DIR + '/layers/' + safeId(l.id) + '.mmd', text, parent: l.parent ?? null, sources: l.sources ?? {} })
        } catch {}
      }
      project.source = 'generated'
    }
    if (!inputs.length) {
      inputs = resolveParentHints(await discover($, cwd))
      project.source = inputs.length ? 'files' : 'none'
    }
    project.texts = new Map(inputs.map(i => [i.id, i.text]))
    const model = buildLayers(inputs)
    project.skipped = inputs.filter(i => !model.byId.has(i.id)).map(i => i.file + ': ' + parseMermaid(i.text).type)
    project.model = model
    const cache = await readJson($, cwd + '/' + DIR + '/layout-cache.json')
    if (cache && cache.v === LAYOUT_VERSION && cache.entries) layoutCache = { dirty: false, entries: cache.entries }
    if (!view.layerId || !model.byId.has(view.layerId)) {
      view.layerId = model.roots[0] ?? model.layers[0]?.id ?? null
      view.sel = null
      view.history = []
    }
    // lay out everything now so drawing never waits, then persist the cache
    for (const L of model.layers) sceneFor(L)
    await saveLayoutCache($)
    project.loaded = true
  } catch (err) {
    project.error = String(err?.message ?? err)
    project.loaded = true
  } finally {
    project.loading = false
    $.ui.invalidate('ui.render')
  }
}

async function saveLayoutCache($) {
  if (!layoutCache.dirty || !project.cwd || !project.model?.layers.length) return
  // keep only entries for current layers
  const live = {}
  for (const L of project.model.layers) {
    const key = hash(LAYOUT_VERSION + ':' + L.diagram.type + ':' + (project.texts.get(L.id) ?? ''))
    if (layoutCache.entries[key]) live[key] = layoutCache.entries[key]
  }
  layoutCache = { dirty: false, entries: live }
  try { await $.fs.write(project.cwd + '/' + DIR + '/layout-cache.json', JSON.stringify({ v: LAYOUT_VERSION, entries: live })) } catch {}
}

// ---------- navigation ----------

function issue(cmd) {
  view.cmdN += 1
  view.cmd = { n: view.cmdN, ...cmd }
  // the static (no Client) fallback keeps its own window
  if (cmd.home) { view.vx = 0; view.vy = 0 }
  view.vx = Math.max(0, (view.vx ?? 0) + (cmd.dx ?? 0))
  view.vy = Math.max(0, (view.vy ?? 0) + (cmd.dy ?? 0))
}

function goLayer($, id, sel = null) {
  if (!project.model?.byId.has(id) || id === view.layerId) return
  view.history.push(view.layerId)
  view.layerId = id
  view.sel = sel
  issue(sel ? { sel, center: true } : { home: true })
  $.ui.invalidate('ui.render')
}

function drill($, nodeId) {
  const L = project.model?.byId.get(view.layerId)
  const kids = L?.childOf[nodeId ?? view.sel] ?? []
  if (kids.length) goLayer($, kids[0])
  else if (nodeId) $.ui.toast('“' + (nodeInfo(L, nodeId)?.label ?? nodeId) + '” has no deeper layer')
}

function up($) {
  const L = project.model?.byId.get(view.layerId)
  if (L?.parent) { const from = L.parent; view.layerId = from.layer; view.sel = from.node; issue({ sel: from.node, center: true }) }
  else if (view.history.length) { view.layerId = view.history.pop(); view.sel = null; issue({ home: true }) }
  $.ui.invalidate('ui.render')
}

// ---------- ask ----------

const ANSWER_SYSTEM = [
  'You are an architecture guide built into a terminal diagram viewer for a software project.',
  'Answer the question about the project\'s architecture using the layered diagrams (mermaid source; layers drill down from context to containers to components) and the file excerpts provided.',
  'Be concise: at most about 180 words unless asked for more. Use Markdown with short paragraphs or bullets, refer to elements by their diagram labels, and cite file paths when they support a point.',
  'If the code contradicts or goes beyond the diagram, say so plainly. Never invent files.',
].join(' ')

async function startAsk($, question) {
  const q = String(question ?? '').trim()
  if (!q || !project.model) return
  if (ask.stop) ask.stop.abort()
  const stop = new AbortController()
  ask = { ...ask, busy: true, q, a: '', err: '', draft: '', stop, scroll: 0 }
  view.expandAnswer = false
  $.ui.invalidate('ui.render')
  try {
    const model = project.model
    const L = model.byId.get(view.layerId)
    const sel = nodeInfo(L, view.sel)
    // all layers, current first
    const ordered = [L, ...model.layers.filter(x => x !== L)].filter(Boolean)
    let layersText = ''
    for (const layer of ordered) {
      const part = describeLayer(layer, project.texts.get(layer.id)) + '\n\n'
      if (layersText.length + part.length > 60000) break
      layersText += part
    }
    const focus = 'The person is viewing layer "' + (L?.title ?? '') + '" (id ' + view.layerId + ')' +
      (sel ? ' with "' + sel.label + '" (id ' + sel.id + ') selected' + (sel.detail ? ': ' + sel.detail : '') : '') + '.'
    // pick files to read
    if (!project.files) project.files = await listProjectFiles($, project.cwd)
    const fileList = project.files.filter(f => !SKIP_DIRS.test(f)).slice(0, 2500)
    const known = new Set(fileList)
    const picked = []
    const srcMap = L?.sources ?? {}
    for (const p of (sel ? srcMap[sel.id] ?? [] : [])) if (known.has(p) && !picked.includes(p)) picked.push(p)
    if (fileList.length) {
      const pick = await $.model.complete({
        model: 'haiku',
        system: 'You choose which source files to read to answer a question about a codebase. Reply with only a JSON array of at most 6 paths copied exactly from the list. Prefer entry points, module roots, configs and files whose names match the elements in question.',
        prompt: 'Question: ' + q + '\n' + focus + '\n\nCurrent layer:\n' + describeLayer(L, project.texts.get(L.id)) + '\n\nFiles:\n' + fileList.join('\n'),
        maxTokens: 400, timeoutMs: 30000,
      }, { signal: stop.signal })
      if (pick.isAnswered) {
        const m = /\[[\s\S]*\]/.exec(pick.text)
        try { for (const p of JSON.parse(m ? m[0] : '[]')) if (typeof p === 'string' && known.has(p) && !picked.includes(p)) picked.push(p) } catch {}
      }
    }
    let excerpts = ''
    for (const p of picked.slice(0, 8)) {
      try {
        const t = await $.fs.read(project.cwd + '/' + p)
        const cut = t.length > 12000 ? t.slice(0, 12000) + '\n… (truncated)' : t
        if (excerpts.length + cut.length > 60000) break
        excerpts += '### ' + p + '\n```\n' + cut + '\n```\n\n'
      } catch {}
    }
    const prior = ask.history.slice(-3).map(h => 'Q: ' + h.q + '\nA: ' + h.a).join('\n\n')
    const r = await $.model.complete({
      model: 'sonnet',
      system: ANSWER_SYSTEM,
      prompt: [
        { text: '# Architecture layers\n\n' + layersText, cache: true },
        { text: (excerpts ? '# File excerpts\n\n' + excerpts : '# No file excerpts were read.\n') + (prior ? '\n# Earlier in this conversation\n\n' + prior + '\n' : '') + '\n# Question\n\n' + focus + '\n\n' + q },
      ],
      maxTokens: 1500, timeoutMs: 180000,
    }, { signal: stop.signal })
    if (ask.stop !== stop) return
    if (r.isAnswered) {
      const a = r.text.trim() + (picked.length ? '\n\n_read: ' + picked.slice(0, 8).join(', ') + '_' : '')
      ask = { ...ask, busy: false, a, history: [...ask.history, { q, a: r.text.trim() }].slice(-6), stop: null }
    } else {
      ask = { ...ask, busy: false, err: r.reason === 'aborted' ? 'cancelled' : 'no answer (' + r.reason + ')', stop: null }
    }
  } catch (err) {
    if (ask.stop === stop) ask = { ...ask, busy: false, err: String(err?.message ?? err), stop: null }
  }
  $.ui.invalidate('ui.render')
}

// ---------- generation ----------

const GENERATE_PROMPT = `Map this project's architecture into layered diagrams for the project-diagram viewer (it draws them natively in the terminal; you never render anything yourself).

First explore the codebase enough to understand it: top-level layout, manifests and build files, entry points, services/apps, data stores, external integrations, and the main modules of each part. Then call the ${TOOL} tool once per layer, parents before children:

1. id "context" — C4Context: the system, the people who use it, and the external systems it talks to.
2. id "containers" — C4Container, parent_layer "context", parent_node = the system's alias: the runnable/deployable parts (apps, services, CLIs, workers, databases, queues) inside one System_Boundary, plus the externals they touch.
3. For each significant container: id "<alias>-components" — C4Component (or a flowchart with one subgraph per package), parent_layer "containers", parent_node = that container's alias: its main modules/components, grouped by Container_Boundary or subgraph per package/directory.
4. Optional, for the 1–3 most important components: a classDiagram of key types or a sequenceDiagram of a key flow, parent_layer = that component layer, parent_node = the component's alias.

Rules:
- Reuse the same alias for the same thing on every layer (letters, digits, _ only). The parent_node must be an alias that exists in the parent layer.
- At most ~20 elements per layer. Short labels; descriptions at most 12 words; relationships get short verb labels (and technology in C4 Rel when useful).
- Fill "sources" with the repo-relative paths that implement each element (alias → [paths]).
- If the tool reports a parse problem, fix the mermaid and call it again with the same id.
- Do not create or edit any other files. When done, reply with a 2–3 line summary.`

async function writeLayer($, input) {
  const id = safeId(input.id ?? '')
  const mermaid = String(input.mermaid ?? '')
  if (!input.id || !mermaid.trim()) return { isError: true, result: 'id and mermaid are required' }
  const d = parseMermaid(mermaid)
  if (d.type === 'unsupported' || d.type === 'empty') return { isError: true, result: 'Unsupported diagram type "' + (d.detail ?? d.type) + '". Use C4Context/C4Container/C4Component, flowchart, classDiagram or sequenceDiagram.' }
  const count = d.type === 'sequence' ? d.participants.length : d.nodes.length
  if (!count) return { isError: true, result: 'The diagram has no elements. Parse notes: ' + (d.errors ?? []).join('; ') }
  const cwd = await $.session.cwd()
  const indexPath = cwd + '/' + DIR + '/index.json'
  const index = (await readJson($, indexPath)) ?? { v: 1, layers: [] }
  const warnings = [...(d.errors ?? []).slice(0, 8)]
  let parent = null
  if (input.parent_layer) {
    const pl = safeId(input.parent_layer)
    const P = index.layers.find(l => l.id === pl)
    if (!P) warnings.push('parent_layer "' + pl + '" does not exist yet; write parents first')
    else {
      parent = { layer: pl, node: String(input.parent_node ?? '') }
      try {
        const ptext = await $.fs.read(cwd + '/' + DIR + '/layers/' + pl + '.mmd')
        if (!nodeById(parseMermaid(ptext), parent.node)) warnings.push('parent_node "' + parent.node + '" is not an alias in layer "' + pl + '"')
      } catch {}
    }
  }
  await $.fs.write(cwd + '/' + DIR + '/layers/' + id + '.mmd', mermaid.trim() + '\n')
  const entry = { id, title: String(input.title ?? '') || d.title || id, parent, sources: input.sources && typeof input.sources === 'object' ? input.sources : {} }
  const at = index.layers.findIndex(l => l.id === id)
  if (at >= 0) index.layers[at] = entry
  else index.layers.push(entry)
  index.updatedAt = await $.clock.now()
  await $.fs.write(indexPath, JSON.stringify(index, null, 2))
  // show it right away
  project.loaded = false
  await loadProject($)
  if (project.model?.byId.has(id) && (await $.ui.panes()).some(p => p.id === PANE)) { view.layerId = id; view.sel = null; issue({ home: true }) }
  const edges = d.type === 'sequence' ? d.items.filter(i => i.t === 'msg').length : d.edges.length
  const layer = project.model?.byId.get(id)
  let preview = ''
  if (layer) {
    const r = rasterize(sceneFor(layer).scene)
    preview = r.w <= 160 && r.h <= 80 ? '\n\nRendered (' + r.w + '×' + r.h + ' cells):\n' + rasterToText(r) : '\n\nRendered size ' + r.w + '×' + r.h + ' cells (large; consider splitting into child layers).'
  }
  return {
    result: 'Saved layer "' + id + '" (' + d.type + ', ' + count + ' elements, ' + edges + ' relations)' +
      (parent ? ' under ' + parent.layer + '/' + parent.node : ' as a root layer') + '.' +
      (warnings.length ? '\nWarnings:\n- ' + warnings.join('\n- ') : '') + preview,
  }
}

// ---------- drawing ----------

function hintsFor() {
  return 'click box: select · click again/⏎: open layer · drag/arrows: pan · Tab: next box · ⌫: up'
}

function drawView($, e, cols, rows, site) {
  const el = $.ui.resolve(e)
  const { Box, Text, Button, Input } = el
  const Client = 'Client' in el ? el.Client : undefined
  const redraw = () => $.ui.invalidate('ui.render')
  cols = Math.max(24, cols)

  if (!project.loaded) {
    return Box({ flexDirection: 'column', children: [Text({ color: 'suggestion', children: [project.loading ? '⠋ Reading diagrams…' : 'Starting…'] })] })
  }
  if (project.error) {
    return Box({ flexDirection: 'column', children: [
      Text({ color: 'error', children: ['project-diagram failed to load: ' + project.error] }),
      Button({ key: 'reload', label: 'Retry', hotkey: 'r', onPress: () => { project.loaded = false; void loadProject($) } }),
    ] })
  }
  const model = project.model
  if (!model || !model.layers.length) {
    const skipped = project.skipped.length ? ['', 'Found but not drawable: ' + project.skipped.slice(0, 4).join(', ')] : []
    return Box({ flexDirection: 'column', rowGap: 1, children: [
      Text({ bold: true, children: ['No architecture diagrams for this project yet'] }),
      Text({ dimColor: true, children: ['Looked in ' + project.scanned + ' Markdown/mermaid files under ' + project.cwd + ' and ' + DIR + '/.' + skipped.join('\n')] }),
      Text({ children: ['Claude can explore the code and write layered C4 diagrams (context → containers → components) for you. They are saved under ' + DIR + '/ and drawn here.'] }),
      Box({ flexDirection: 'row', columnGap: 2, children: [
        Button({ key: 'generate', label: 'Generate with Claude', hotkey: 'g', autoFocus: true, onPress: () => startGenerate($) }),
        Button({ key: 'reload', label: 'Look again', hotkey: 'r', onPress: () => { project.loaded = false; void loadProject($) } }),
      ] }),
    ] })
  }

  const L = model.byId.get(view.layerId) ?? model.byId.get(model.roots[0])
  if (!L) return Text({ children: ['No layer selected'] })
  const { scene, key: sceneKey } = sceneFor(L)
  const sel = nodeInfo(L, view.sel)
  const d = L.diagram

  // ---- header: layer tabs ----
  const nav = navList(model, L.id)
  const tabs = nav.map((o, i) => Button({
    key: 'tab:' + o.id, hotkey: String(i + 1), plain: true,
    label: (o.id === L.id ? '▸' : '') + '·'.repeat(Math.min(3, o.depth)) + truncate(narrow(o.title), 22),
    ...(o.id === L.id ? {} : { dimColor: true }),
    onPress: () => goLayer($, o.id),
  }))
  const header = Box({ key: 'tabs', flexDirection: 'row', columnGap: 2, height: 1, overflow: 'hidden', children: tabs })

  // ---- info rows ----
  const crumbs = pathTo(model, L.id).map(l => truncate(narrow(l.title), 28)).join(' › ')
  const counts = d.type === 'sequence' ? d.participants.length + ' participants · ' + d.items.filter(i => i.t === 'msg').length + ' messages' : d.nodes.length + ' elements · ' + d.edges.length + ' relations'
  const kind = d.type === 'c4' ? 'C4 ' + (d.level ?? '') : d.type
  const info1 = Text({ key: 'crumbs', wrap: 'truncate-end', children: [
    Text({ key: 'c', bold: true, children: [crumbs] }),
    Text({ key: 'k', dimColor: true, children: ['  ' + kind + ' · ' + counts + (L.file ? ' · ' + L.file : '')] }),
  ] })
  let info2
  if (sel) {
    const kids = sel.children.map(id => model.byId.get(id)?.title).filter(Boolean)
    info2 = Text({ key: 'sel', wrap: 'truncate-end', children: [
      Text({ key: 'dot', color: colorOfHue(sel.hue), children: ['● '] }),
      Text({ key: 'l', bold: true, children: [narrow(sel.label).replace(/\n/g, ' ')] }),
      Text({ key: 'd', dimColor: true, children: [sel.detail ? '  ' + narrow(sel.detail) : ''] }),
      Text({ key: 'o', color: 'suggestion', children: [kids.length ? '   ⏎ open: ' + kids.join(', ') : ''] }),
    ] })
  } else {
    info2 = Text({ key: 'hint', dimColor: true, wrap: 'truncate-end', children: [Client ? hintsFor() : 'Use the buttons below to pan and select'] })
  }

  // ---- ask area ----
  const hasAnswer = Boolean(ask.q)
  const footerRows = 1
  const inputRows = 1
  let answerRows = 0
  const aLines = hasAnswer && !ask.busy && !ask.err ? answerLines(ask.a, Math.max(10, cols - 4)) : []
  if (hasAnswer) {
    const body = ask.busy || ask.err ? 1 : aLines.length
    answerRows = view.expandAnswer ? Math.max(6, rows - 14) : Math.min(10, body + 3)
  }
  const answerBodyRows = Math.max(1, answerRows - 3)
  const maxScroll = Math.max(0, aLines.length - answerBodyRows)
  ask.scroll = Math.max(0, Math.min(ask.scroll, maxScroll))
  const diagramRows = Math.max(5, rows - 2 - 1 - answerRows - inputRows - footerRows)

  let diagram
  const sceneChars = sceneSizes.get(sceneKey) ?? (sceneSizes.set(sceneKey, JSON.stringify(scene).length), sceneSizes.get(sceneKey))
  if (Client && sceneChars < 95000) {
    diagram = Client({
      key: 'viewer:' + L.id, module: './viewer.js', width: '100%', height: diagramRows,
      props: { scene, sceneKey, sel: view.sel, cmd: view.cmd, cols, rows: diagramRows },
    })
  } else {
    const r = rasterize(scene, { sel: view.sel })
    const vx = Math.max(0, Math.min(view.vx ?? 0, scene.w - cols)), vy = Math.max(0, Math.min(view.vy ?? 0, scene.h - diagramRows))
    const lines = viewportRuns(r, vx, vy, cols, diagramRows).map((runs, y) => Text({ key: 'r' + y, mono: true, wrap: 'truncate', children: runs.map(([t, sid], k) => {
      const st = r.styles[sid] ?? {}
      return Text({ key: String(k), ...(st.c ? { color: st.c } : {}), ...(st.b ? { bold: true } : {}), ...(st.d ? { dimColor: true } : {}), ...(st.i ? { inverse: true } : {}), children: [t] })
    }) }))
    diagram = Box({ key: 'static', flexDirection: 'column', height: diagramRows, overflow: 'hidden', children: lines })
  }

  const children = [header, info1, info2, Box({ key: 'diagram-frame', height: diagramRows, overflow: 'hidden', children: [diagram] })]
  if (hasAnswer) {
    const shown = aLines.slice(ask.scroll, ask.scroll + answerBodyRows)
    const answerBody = ask.busy
      ? [Text({ key: 'busy', color: 'suggestion', children: ['⠋ reading the diagrams and code…'] })]
      : ask.err ? [Text({ key: 'err', color: 'error', children: [ask.err] })]
      : shown.map((l, i) => Text({ key: 'a' + i, wrap: 'truncate', ...(l.bold ? { bold: true } : {}), ...(l.dim ? { dimColor: true } : {}), ...(l.code ? { color: 'suggestion' } : {}), children: [l.t || ' '] }))
    const more = maxScroll > 0 ? '  ' + (ask.scroll + 1) + '-' + Math.min(aLines.length, ask.scroll + answerBodyRows) + '/' + aLines.length + ' · m: more · b: back' : ''
    children.push(Box({
      key: 'answer-box', flexDirection: 'column', borderStyle: 'round', borderColor: 'suggestion', paddingX: 1,
      height: answerRows, overflow: 'hidden',
      children: [Text({ key: 'q', wrap: 'truncate-end', children: [Text({ key: 'qq', dimColor: true, children: ['Q: ' + narrow(ask.q)] }), Text({ key: 'more', color: 'suggestion', children: [more] })] }), ...answerBody],
    }))
  }
  children.push(Input({
    key: 'ask', label: 'Ask', value: ask.draft,
    placeholder: ask.busy ? 'thinking… (Enter on empty cancels)' : 'a question about this architecture' + (sel ? ' or “' + truncate(narrow(sel.label), 24) + '”' : ''),
    submitLabel: 'ask',
    onInput: (v) => { ask.draft = v },
    onSubmit: (v) => {
      if (!v.trim() && ask.busy && ask.stop) { ask.stop.abort(); return }
      void startAsk($, v)
      // hand the keys back to the hotkeys (m/b/x…); Enter on "ask" returns here
      void $.ui.focus({ requestId: e.requestId ?? PANE, key: 'ask-focus' }).catch(() => undefined)
    },
  }))

  // ---- footer: keyboard buttons (work while the pane, not the diagram, has focus) ----
  const pan = (dx, dy) => () => { issue({ dx, dy }); redraw() }
  const btn = (key, hotkey, label, onPress, extra = {}) => Button({ key, hotkey, label, plain: true, onPress, ...extra })
  const footer = Box({ key: 'footer', flexDirection: 'row', columnGap: 2, height: 1, overflow: 'hidden', children: [
    btn('pan-l', 'h', '←', pan(-8, 0)), btn('pan-d', 'j', '↓', pan(0, 4)), btn('pan-u', 'k', '↑', pan(0, -4)), btn('pan-r', 'l', '→', pan(8, 0)),
    btn('next', 'n', 'next box', () => { issue({ next: 1 }); redraw() }),
    btn('open', 'o', 'open', () => drill($, view.sel), sel?.children.length ? {} : { dimColor: true }),
    btn('up', 'u', 'up', () => up($), L.parent || view.history.length ? {} : { dimColor: true }),
    btn('ask-focus', 'a', 'ask', async () => { try { await $.ui.focus({ requestId: e.requestId ?? PANE, key: 'ask' }) } catch {} }),
    ...(hasAnswer ? [btn('expand', 'x', view.expandAnswer ? 'shrink answer' : 'expand answer', () => { view.expandAnswer = !view.expandAnswer; redraw() })] : []),
    ...(maxScroll > 0 ? [
      btn('more', 'm', 'more', () => { ask.scroll = Math.min(maxScroll, ask.scroll + Math.max(1, answerBodyRows - 1)); redraw() }),
      btn('back', 'b', 'back', () => { ask.scroll = Math.max(0, ask.scroll - Math.max(1, answerBodyRows - 1)); redraw() }),
    ] : []),
    btn('regen', 'g', project.source === 'generated' ? 'regenerate' : 'generate', () => startGenerate($), { dimColor: true }),
    btn('reload', 'r', 'reload', () => { project.loaded = false; void loadProject($) }, { dimColor: true }),
  ] })
  children.push(footer)
  return Box({ flexDirection: 'column', width: '100%', height: rows, overflow: 'hidden', children })
}

const PALETTE_256 = [39, 78, 214, 170, 44, 203, 141, 149, 220, 75, 209, 115, 183, 107, 167, 110]
function colorOfHue(h) {
  if (h == null || h === -1) return 'ansi256(244)'
  if (h === -2) return 'ansi256(152)'
  return 'ansi256(' + PALETTE_256[h % PALETTE_256.length] + ')'
}

async function startGenerate($) {
  const cwd = await $.session.cwd()
  // start from a clean index so stale layers do not linger
  try { await $.fs.write(cwd + '/' + DIR + '/index.json', JSON.stringify({ v: 1, layers: [] }, null, 2)) } catch {}
  project.loaded = false
  view.layerId = null
  await loadProject($)
  await $.prompt.submit({ text: GENERATE_PROMPT })
  $.ui.toast('Claude is mapping the project; layers appear here as they are written')
}

async function openPane($) {
  if (!project.loaded && !project.loading) void loadProject($)
  return $.ui.open({ id: PANE, title: 'Architecture', focus: true, closeOnEscape: true, rows: 48, columns: 400 })
}

// ---------- hooks ----------

export function register(on) {
  on('session.start', async ($, e, next) => {
    try {
      await $.command.register({ name: 'diagram', description: 'Show this project\'s architecture diagrams (C4/flowchart/class/sequence), drill down, and ask about them', argumentHint: '[wide|generate|reload|close]', immediate: true })
    } catch {}
    try {
      await $.tool.register({
        name: 'write_layer',
        description: 'Save one architecture diagram layer (mermaid: C4Context/C4Container/C4Component, flowchart, classDiagram or sequenceDiagram) for the project-diagram viewer. Layers form a drill-down tree via parent_layer/parent_node. Returns parse warnings and a text rendering of the result.',
        inputSchema: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Stable layer id, e.g. "context", "containers", "api-components"' },
            title: { type: 'string', description: 'Short human title shown in the layer tabs' },
            mermaid: { type: 'string', description: 'The mermaid source of this layer' },
            parent_layer: { type: 'string', description: 'Id of the layer this one drills down from (omit for the root)' },
            parent_node: { type: 'string', description: 'Alias of the element in the parent layer that this layer details' },
            sources: { type: 'object', description: 'Map of element alias → array of repo-relative file paths implementing it', additionalProperties: { type: 'array', items: { type: 'string' } } },
          },
          required: ['id', 'mermaid'],
        },
      })
    } catch {}
    return next(e)
  })

  on('command.run', { command: 'diagram' }, async ($, e) => {
    const arg = String(e.args ?? '').trim().toLowerCase()
    if (arg === 'close') { await $.ui.close({ id: PANE }); return {} }
    if (arg === 'reload') { project.loaded = false; await loadProject($); return { text: 'Reloaded ' + (project.model?.layers.length ?? 0) + ' diagram layer(s) from ' + project.source + '.' } }
    if (arg === 'generate' || arg === 'regenerate' || arg === 'refresh') {
      await openPane($)
      await startGenerate($)
      return {}
    }
    if (arg === 'wide') {
      if (!project.loaded) await loadProject($)
      view.wide = true
      await $.ui.place({ id: PLACED })
      return {}
    }
    if (arg === 'help') return { text: 'Usage: /diagram [wide|generate|reload|close]. In the pane: click a box to select it, click again or ⏎ to open its layer, drag or use arrows/hjkl to pan, Tab for the next box, ⌫ to go up, digits switch layers, type in Ask to question the architecture.' }
    const opened = await openPane($)
    if (!opened.isPlaced) return { text: 'project-diagram: pane not shown (' + opened.reason + '). Try /diagram wide.' }
    return {}
  })

  on('tool.call', { tool: TOOL }, async ($, e) => {
    try {
      return await writeLayer($, e.input ?? e)
    } catch (err) {
      return { isError: true, result: 'write_layer failed: ' + String(err?.message ?? err) }
    }
  })

  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== PANE) return next(e)
    const rows = Math.max(12, e.props.scroll?.bodyRows ?? 30)
    return drawView($, e, e.props.bodyColumns, rows, 'pane')
  }).catch(async ($, e, next) => {
    if (e.requestId !== PANE) return next(e)
    const { Text } = $.ui.resolve(e)
    return Text({ color: 'error', children: ['project-diagram failed to draw (' + next.error.kind + ': ' + truncate(String(next.error.message ?? ''), 200) + '). /diagram reload to retry'] })
  })

  on('ui.render', { component: 'Placed' }, async ($, e, next) => {
    if (e.props.plugin !== PLUGIN || e.props.id !== PLACED) return next(e)
    if (!view.wide) { const { Box } = $.ui.resolve(e); return Box({}) }
    const cols = (e.viewport?.columns ?? 120) - 2
    const rows = Math.max(16, (e.viewport?.rows ?? 40) - 8)
    return drawView($, e, cols, rows, 'placed')
  }).catch(async ($, e, next) => {
    const { Text } = $.ui.resolve(e)
    return Text({ color: 'error', children: ['project-diagram failed to draw (' + next.error.kind + ')'] })
  })

  on('ui.message', async ($, e, next) => {
    if (e.requestId !== PANE && !String(e.element ?? '').startsWith('viewer:')) return next(e)
    const m = e.data ?? {}
    if ('select' in m) { view.sel = m.select ?? null; $.ui.invalidate('ui.render') }
    else if (m.drill) { view.sel = m.drill; drill($, m.drill) }
    else if (m.up) up($)
    else if (m.layer) { const o = navList(project.model, view.layerId)[m.layer - 1]; if (o) goLayer($, o.id) }
    else if (m.ask) { try { await $.ui.focus({ requestId: PANE, key: 'ask' }) } catch {} }
    return {}
  })

  // mouse wheel over the pane pans the diagram instead of scrolling the pane
  on('ui.scroll', async ($, e, next) => {
    if (e.requestId !== PANE || e.origin?.kind !== 'person') return next(e)
    if (!e.pointer) return next(e)
    issue({ dy: e.by * 2 })
    $.ui.invalidate('ui.render')
    return {}
  })

  on('ui.close', async ($, e, next) => {
    if (e.id === PANE && ask.stop) ask.stop.abort()
    return next(e)
  })
}
