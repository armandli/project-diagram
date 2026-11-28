// Native mermaid parser: flowchart/graph, C4 (Context/Container/Component/
// Dynamic/Deployment), classDiagram and sequenceDiagram into one small model.
// Pure: no `$`, no I/O. Unknown syntax is skipped and reported in `errors`.
//
// Graph model:
//   { type, title, direction, nodes: Node[], groups: Group[], edges: Edge[], errors }
//   Node  { id, label, kind, shape, group, ext, stereo?, tech?, desc?, sections? }
//   Group { id, label, parent, kind }
//   Edge  { from, to, label, style: solid|dotted|thick|invis, head, tail }
// Sequence model:
//   { type: 'sequence', title, participants: [{ id, label, kind }], items: [...] }

export function detectType(src) {
  for (const raw of src.split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('%%') || line === '---') continue
    if (/^(title|config|theme|look|layout)\s*:/.test(line)) continue
    const m = /^([A-Za-z0-9_-]+)/.exec(line)
    if (!m) continue
    const w = m[1]
    if (w === 'graph' || w === 'flowchart' || w === 'flowchart-elk') return 'flowchart'
    if (/^C4(Context|Container|Component|Dynamic|Deployment)$/.test(w)) return 'c4'
    if (w === 'classDiagram' || w === 'classDiagram-v2') return 'class'
    if (w === 'sequenceDiagram') return 'sequence'
    return 'unsupported:' + w
  }
  return 'empty'
}

export function parseMermaid(src) {
  const text = stripFrontMatter(String(src ?? '').replace(/\r\n?/g, '\n'))
  const type = detectType(text.body)
  let d
  if (type === 'flowchart') d = parseFlowchart(text.body)
  else if (type === 'c4') d = parseC4(text.body)
  else if (type === 'class') d = parseClass(text.body)
  else if (type === 'sequence') d = parseSequence(text.body)
  else d = { type: 'unsupported', detail: type.replace(/^unsupported:/, ''), nodes: [], groups: [], edges: [], errors: ['unsupported diagram type: ' + type.replace(/^unsupported:/, '')] }
  if (!d.title && text.title) d.title = text.title
  return d
}

function stripFrontMatter(src) {
  let title = ''
  let body = src
  const fm = /^\s*---\n([\s\S]*?)\n---\s*\n/.exec(src)
  if (fm) {
    const t = /^\s*title\s*:\s*(.+)$/m.exec(fm[1])
    if (t) title = unquote(t[1].trim())
    body = src.slice(fm[0].length)
  }
  return { title, body }
}

// ---------- shared helpers ----------

export function cleanLabel(s) {
  if (s == null) return ''
  let t = String(s).trim()
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) t = t.slice(1, -1)
  if (t.startsWith('`') && t.endsWith('`') && t.length >= 2) t = t.slice(1, -1)
  t = t.replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/#quot;/g, '"').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/#\d+;/g, '')
    .replace(/\*\*(.+?)\*\*/g, '$1').replace(/(^|\s)_(.+?)_(\s|$)/g, '$1$2$3')
    .replace(/\\n/g, '\n')
    .replace(/fa:fa-[\w-]+\s*/g, '')
  return t.split('\n').map(l => l.trim()).join('\n').trim()
}

function unquote(s) {
  const t = String(s).trim()
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1)
  return t
}

function stripComment(line) {
  // `%%` starts a comment unless inside quotes
  let q = false
  for (let i = 0; i < line.length - 1; i++) {
    const c = line[i]
    if (c === '"') q = !q
    else if (!q && c === '%' && line[i + 1] === '%') return line.slice(0, i)
  }
  return line
}

// split on `;` outside quotes and brackets
function splitStatements(line) {
  const out = []
  let depth = 0, q = false, start = 0
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (c === '"') q = !q
    else if (q) continue
    else if ('[({'.includes(c)) depth++
    else if (')]}'.includes(c)) depth = Math.max(0, depth - 1)
    else if (c === ';' && depth === 0) { out.push(line.slice(start, i)); start = i + 1 }
  }
  out.push(line.slice(start))
  return out.map(s => s.trim()).filter(Boolean)
}

function splitArgs(s) {
  const out = []
  let q = false, depth = 0, cur = ''
  for (const c of s) {
    if (c === '"') { q = !q; cur += c; continue }
    if (!q && c === '(') depth++
    if (!q && c === ')') depth--
    if (!q && depth === 0 && c === ',') { out.push(cur.trim()); cur = ''; continue }
    cur += c
  }
  if (cur.trim() || out.length) out.push(cur.trim())
  return out
}

function newGraph(type) {
  return { type, title: '', direction: 'TB', nodes: [], groups: [], edges: [], errors: [] }
}

function ensureNode(d, index, id, init) {
  let n = index.get(id)
  if (!n) {
    n = { id, label: id, kind: 'node', shape: 'rect', group: null, ext: false, explicit: false, seq: d._seq = (d._seq ?? 0) + 1, ...init }
    index.set(id, n)
    d.nodes.push(n)
  }
  return n
}

// ---------- flowchart ----------

const SHAPES = [
  ['(((', ')))', 'circle'], ['([', '])', 'stadium'], ['[[', ']]', 'subroutine'], ['[(', ')]', 'db'],
  ['((', '))', 'circle'], ['{{', '}}', 'hexagon'], ['[/', '/]', 'parallelogram'], ['[\\', '\\]', 'parallelogram'],
  ['[/', '\\]', 'trapezoid'], ['[\\', '/]', 'trapezoid'], ['>', ']', 'flag'], ['[', ']', 'rect'],
  ['(', ')', 'round'], ['{', '}', 'diamond'],
]

const NEW_SHAPES = {
  rect: 'rect', rounded: 'round', 'rounded-rectangle': 'round', stadium: 'stadium', circle: 'circle', circ: 'circle',
  diamond: 'diamond', diam: 'diamond', decision: 'diamond', hex: 'hexagon', hexagon: 'hexagon', cyl: 'db',
  cylinder: 'db', database: 'db', db: 'db', 'lin-cyl': 'db', 'h-cyl': 'db', das: 'db', subroutine: 'subroutine',
  doc: 'doc', document: 'doc', docs: 'doc', 'lean-r': 'parallelogram', 'lean-l': 'parallelogram',
  'trap-b': 'trapezoid', 'trap-t': 'trapezoid', 'sm-circ': 'circle', 'dbl-circ': 'circle', 'fr-rect': 'subroutine',
  queue: 'queue', 'notch-rect': 'rect', cloud: 'round', person: 'person', actor: 'person',
}

const ID_RE = /^[A-Za-z0-9_À-￿]+(?:[.\-][A-Za-z0-9_À-￿]+)*/

function readNodeRef(s, i) {
  const m = ID_RE.exec(s.slice(i))
  if (!m) return null
  const id = m[0]
  let j = i + id.length
  let label = null, shape = null
  // new shape syntax: id@{ shape: x, label: "y" }
  if (s.startsWith('@{', j)) {
    const close = s.indexOf('}', j)
    if (close > 0) {
      const body = s.slice(j + 2, close)
      for (const part of splitArgs(body)) {
        const kv = /^\s*(\w+)\s*:\s*(.*)$/.exec(part)
        if (!kv) continue
        if (kv[1] === 'shape') shape = NEW_SHAPES[unquote(kv[2])] ?? 'rect'
        if (kv[1] === 'label') label = cleanLabel(kv[2])
      }
      j = close + 1
    }
  } else {
    for (const [open, closeTok, sh] of SHAPES) {
      if (!s.startsWith(open, j)) continue
      let k = j + open.length
      let inner
      while (s[k] === ' ') k++
      if (s[k] === '"') {
        const endq = s.indexOf('"', k + 1)
        if (endq < 0) continue
        inner = s.slice(k, endq + 1)
        k = endq + 1
        while (s[k] === ' ') k++
        if (!s.startsWith(closeTok, k)) continue
        j = k + closeTok.length
      } else {
        const end = s.indexOf(closeTok, k)
        if (end < 0) continue
        inner = s.slice(j + open.length, end)
        j = end + closeTok.length
      }
      label = cleanLabel(inner)
      shape = sh
      break
    }
  }
  const cls = /^:::[\w-]+/.exec(s.slice(j))
  if (cls) j += cls[0].length
  return { id, label, shape, end: j }
}

const TEXT_LINK_OPEN = /^(<)?(--|==|-\.)(?=\s)/
const LINK_RE = /^(<)?(-{2,}|={2,}|-\.+-|~{3,})(>|o(?=\s)|x(?=\s))?/

function readLink(s, i) {
  let j = i
  while (s[j] === ' ' || s[j] === '\t') j++
  const rest = s.slice(j)
  let tok = null, label = ''
  const open = TEXT_LINK_OPEN.exec(rest)
  if (open) {
    const kind = open[2]
    const closeRe = kind === '--' ? /\s(-{2,}>|-{3,}|--[ox])(?=\s|[A-Za-z0-9_"])/ : kind === '==' ? /\s(={2,}>|={3,}|==[ox])(?=\s|[A-Za-z0-9_"])/ : /\s(\.-+>|\.-+)(?=\s|[A-Za-z0-9_"])/
    const after = rest.slice(open[0].length)
    const c = closeRe.exec(after)
    if (c) {
      label = cleanLabel(after.slice(0, c.index))
      const closeTok = c[1]
      tok = (open[1] ?? '') + kind + closeTok
      j += open[0].length + c.index + c[0].length
    }
  }
  if (!tok) {
    const m = LINK_RE.exec(rest)
    if (!m) return null
    tok = m[0]
    j += m[0].length
  }
  while (s[j] === ' ') j++
  if (s[j] === '|') {
    const end = s.indexOf('|', j + 1)
    if (end > 0) { label = cleanLabel(s.slice(j + 1, end)); j = end + 1 }
  }
  const style = tok.includes('~') ? 'invis' : tok.includes('=') ? 'thick' : tok.includes('.') ? 'dotted' : 'solid'
  const last = tok[tok.length - 1]
  const head = last === '>' ? 'arrow' : last === 'o' ? 'circle' : last === 'x' ? 'cross' : 'none'
  const tail = tok.startsWith('<') ? 'arrow' : 'none'
  return { label, style, head, tail, end: j }
}

function readNodeGroup(s, i) {
  const refs = []
  let j = i
  for (;;) {
    while (s[j] === ' ' || s[j] === '\t') j++
    const r = readNodeRef(s, j)
    if (!r) break
    refs.push(r)
    j = r.end
    let k = j
    while (s[k] === ' ') k++
    if (s[k] === '&') { j = k + 1; continue }
    break
  }
  return refs.length ? { refs, end: j } : null
}

export function parseFlowchart(src) {
  const d = newGraph('flowchart')
  const index = new Map()
  const groupIds = new Set()
  const stack = []
  const lines = src.split('\n')
  let headerSeen = false
  let anon = 0
  for (const raw of lines) {
    const line = stripComment(raw).trim()
    if (!line) continue
    if (!headerSeen) {
      const h = /^(graph|flowchart|flowchart-elk)\b\s*(TB|TD|BT|LR|RL)?\s*;?\s*(.*)$/.exec(line)
      if (h) {
        headerSeen = true
        d.direction = normDir(h[2] ?? 'TB')
        if (h[3]) handleFlowStatements(h[3])
        continue
      }
      if (/^(title|config|theme)\s*:/.test(line)) continue
    }
    handleFlowStatements(line)
  }
  function handleFlowStatements(line) {
    for (const st of splitStatements(line)) handleFlowStatement(st)
  }
  function handleFlowStatement(st) {
    let m
    if ((m = /^subgraph\s+(.*)$/.exec(st))) {
      let rest = m[1].trim(), id, label
      const br = /^([^\s\["]+)\s*\[(.*)\]\s*$/.exec(rest)
      if (br) { id = br[1]; label = cleanLabel(br[2]) }
      else if (rest.startsWith('"')) { label = cleanLabel(rest); id = 'subgraph_' + (++anon) }
      else if (/\s/.test(rest)) { label = cleanLabel(rest); id = rest.replace(/\s+/g, '_') }
      else { id = rest; label = cleanLabel(rest) }
      const g = { id, label, parent: stack.length ? stack[stack.length - 1] : null, kind: 'subgraph', seq: d._seq = (d._seq ?? 0) + 1 }
      d.groups.push(g)
      groupIds.add(id)
      stack.push(id)
      return
    }
    if (st === 'end') { stack.pop(); return }
    if (/^direction\s+/.test(st)) return
    if (/^(classDef|class|style|linkStyle|click|accTitle|accDescr|callback|link)\b/.test(st)) return
    // chain
    let first = readNodeGroup(st, 0)
    if (!first) { d.errors.push('could not read: ' + st.slice(0, 60)); return }
    declare(first.refs)
    let j = first.end
    let prev = first.refs
    for (;;) {
      const link = readLink(st, j)
      if (!link) break
      const nextGroup = readNodeGroup(st, link.end)
      if (!nextGroup) { d.errors.push('dangling link: ' + st.slice(0, 60)); break }
      declare(nextGroup.refs)
      for (const a of prev) for (const b of nextGroup.refs) {
        d.edges.push({ from: a.id, to: b.id, label: link.label, style: link.style, head: link.head, tail: link.tail })
      }
      prev = nextGroup.refs
      j = nextGroup.end
    }
  }
  function declare(refs) {
    for (const r of refs) {
      if (groupIds.has(r.id) && !r.shape) continue
      const n = ensureNode(d, index, r.id, {})
      if (r.label != null) { n.label = r.label; n.explicit = true }
      if (r.shape) { n.shape = r.shape; n.explicit = true }
      if (n.group == null && stack.length) n.group = stack[stack.length - 1]
    }
  }
  // a subgraph id that also became a node by reference only: drop the node
  d.nodes = d.nodes.filter(n => !(groupIds.has(n.id) && !n.explicit))
  for (const n of d.nodes) {
    if (n.shape === 'db') n.kind = 'db'
    else if (n.shape === 'queue') n.kind = 'queue'
    else if (n.shape === 'person') n.kind = 'person'
    else if (n.shape === 'diamond') n.kind = 'decision'
  }
  return d
}

function normDir(d) {
  const u = String(d).toUpperCase()
  return u === 'TD' ? 'TB' : (['TB', 'BT', 'LR', 'RL'].includes(u) ? u : 'TB')
}

// ---------- C4 ----------

const C4_ELEMENTS = {
  Person: ['person', null], Person_Ext: ['person', 'ext'],
  System: ['system', null], System_Ext: ['system', 'ext'], SystemDb: ['system', 'db'], SystemDb_Ext: ['system', 'db-ext'],
  SystemQueue: ['system', 'queue'], SystemQueue_Ext: ['system', 'queue-ext'],
  Container: ['container', null], Container_Ext: ['container', 'ext'], ContainerDb: ['container', 'db'], ContainerDb_Ext: ['container', 'db-ext'],
  ContainerQueue: ['container', 'queue'], ContainerQueue_Ext: ['container', 'queue-ext'],
  Component: ['component', null], Component_Ext: ['component', 'ext'], ComponentDb: ['component', 'db'], ComponentDb_Ext: ['component', 'db-ext'],
  ComponentQueue: ['component', 'queue'], ComponentQueue_Ext: ['component', 'queue-ext'],
}
const C4_BOUNDARIES = new Set(['Boundary', 'Enterprise_Boundary', 'System_Boundary', 'Container_Boundary', 'Deployment_Node', 'Deployment_Node_L', 'Deployment_Node_R', 'Node', 'Node_L', 'Node_R'])
const C4_RELS = new Set(['Rel', 'BiRel', 'Rel_U', 'Rel_Up', 'Rel_D', 'Rel_Down', 'Rel_L', 'Rel_Left', 'Rel_R', 'Rel_Right', 'Rel_Back', 'RelIndex', 'Rel_Neighbor', 'Rel_Back_Neighbor'])

export function parseC4(src) {
  const d = newGraph('c4')
  d.direction = 'TB'
  const index = new Map()
  const stack = []
  for (const raw of src.split('\n')) {
    let line = stripComment(raw).trim()
    if (!line) continue
    let m
    if ((m = /^(C4\w+)/.exec(line))) { d.level = m[1].slice(2).toLowerCase(); continue }
    if ((m = /^title\s+(.*)$/.exec(line))) { d.title = cleanLabel(m[1]); continue }
    while (line.startsWith('}')) { stack.pop(); line = line.slice(1).trim() }
    if (!line) continue
    if (line === '{') continue
    const call = /^(\w+)\s*\((.*)\)\s*(\{)?\s*(\})?\s*$/.exec(line)
    if (!call) { if (!/^(direction|UpdateElementStyle|UpdateRelStyle|UpdateLayoutConfig|UpdateBoundaryStyle|AddElementTag|AddRelTag)/.test(line)) d.errors.push('could not read: ' + line.slice(0, 60)); continue }
    const fn = call[1]
    const args = splitArgs(call[2]).filter(a => !/^\$\w+\s*=/.test(a)).map(a => cleanLabel(a))
    if (C4_ELEMENTS[fn]) {
      const [kind, mod] = C4_ELEMENTS[fn]
      const [alias, label, a3, a4] = args
      const hasTech = kind === 'container' || kind === 'component'
      const n = ensureNode(d, index, alias, {})
      n.label = label || alias
      n.kind = mod?.startsWith('db') ? 'db' : mod?.startsWith('queue') ? 'queue' : kind
      n.level = kind
      n.ext = Boolean(mod && mod.includes('ext'))
      n.tech = hasTech ? (a3 ?? '') : ''
      n.desc = hasTech ? (a4 ?? '') : (a3 ?? '')
      n.stereo = (kind === 'person' ? 'person' : kind) + (n.kind === 'db' ? ' db' : n.kind === 'queue' ? ' queue' : '') + (n.ext ? ' ext' : '')
      n.explicit = true
      n.group = stack.length ? stack[stack.length - 1] : null
      if (call[3]) stack.push(alias) // rare: element with body
    } else if (C4_BOUNDARIES.has(fn)) {
      const [alias, label, type, descr] = args
      d.groups.push({
        id: alias, label: label || alias, parent: stack.length ? stack[stack.length - 1] : null, seq: d._seq = (d._seq ?? 0) + 1,
        kind: fn.startsWith('Deployment') || fn.startsWith('Node') ? 'node' : fn.replace(/_Boundary$/, '').toLowerCase() || 'boundary',
        type: type ?? '', desc: descr ?? '',
      })
      if (call[3] && !call[4]) stack.push(alias)
    } else if (C4_RELS.has(fn)) {
      let a = args
      if (fn === 'RelIndex') a = args.slice(1)
      let [from, to, label, tech] = a
      if (fn === 'Rel_Back' || fn === 'Rel_Back_Neighbor') [from, to] = [to, from]
      if (!from || !to) continue
      d.edges.push({
        from, to, label: label ?? '', tech: tech ?? '', style: 'solid', head: 'arrow', tail: fn === 'BiRel' ? 'arrow' : 'none',
        hint: /_(U|Up)$/.test(fn) ? 'up' : /_(D|Down)$/.test(fn) ? 'down' : /_(L|Left)$/.test(fn) ? 'left' : /_(R|Right)$/.test(fn) ? 'right' : undefined,
      })
    }
  }
  // relations may name elements never declared
  for (const e of d.edges) for (const id of [e.from, e.to]) {
    if (!index.has(id) && !d.groups.some(g => g.id === id)) ensureNode(d, index, id, { kind: 'system' })
  }
  return d
}

// ---------- class ----------

const REL_RE = /^([\w.$`~-]+?)\s*(?:"([^"]*)"\s*)?(<\||\*|o|<|\}|\|)?(--|\.\.)(\|>|\*|o|>|\{|\|)?\s*(?:"([^"]*)"\s*)?([\w.$`~-]+)\s*(?::\s*(.*))?$/

export function parseClass(src) {
  const d = newGraph('class')
  d.direction = 'TB'
  const index = new Map()
  const groupStack = []
  let inClass = null
  let header = false
  const getClass = (name) => {
    const id = classId(name)
    const n = ensureNode(d, index, id, { kind: 'class', sections: [[], []] })
    if (!n.sections) n.sections = [[], []]
    if (!n.explicitLabel) n.label = classLabel(name)
    if (n.group == null && groupStack.length) n.group = groupStack[groupStack.length - 1]
    return n
  }
  const addMember = (n, mem) => {
    const t = mem.trim()
    if (!t) return
    const ann = /^<<(.+)>>$/.exec(t)
    if (ann) { n.stereo = ann[1].trim(); return }
    const pretty = t.replace(/~([^~]+)~/g, '<$1>')
    if (pretty.includes('(')) n.sections[1].push(pretty)
    else n.sections[0].push(pretty)
  }
  for (const raw of src.split('\n')) {
    const line = stripComment(raw).trim()
    if (!line) continue
    if (!header && /^classDiagram/.test(line)) { header = true; continue }
    if (inClass) {
      if (line.startsWith('}')) { inClass = null; continue }
      addMember(inClass, line)
      continue
    }
    let m
    if ((m = /^direction\s+(TB|TD|BT|LR|RL)/.exec(line))) { d.direction = normDir(m[1]); continue }
    if ((m = /^namespace\s+([\w.]+)\s*\{?$/.exec(line))) {
      d.groups.push({ id: m[1], label: m[1], parent: groupStack.length ? groupStack[groupStack.length - 1] : null, kind: 'namespace', seq: d._seq = (d._seq ?? 0) + 1 })
      groupStack.push(m[1]); continue
    }
    if (line === '}') { groupStack.pop(); continue }
    if ((m = /^class\s+([\w.$`~-]+)\s*(?:\["([^"]*)"\])?\s*(?::::[\w-]+)?\s*(\{)?\s*(\})?$/.exec(line))) {
      const n = getClass(m[1])
      if (m[2]) { n.label = cleanLabel(m[2]); n.explicitLabel = true }
      n.explicit = true
      if (m[3] && !m[4]) inClass = n
      continue
    }
    if ((m = /^<<(.+)>>\s*([\w.$`~-]+)$/.exec(line))) { getClass(m[2]).stereo = m[1].trim(); continue }
    if (/^(note|style|classDef|cssClass|click|link|callback)\b/.test(line)) continue
    if ((m = REL_RE.exec(line))) {
      const [, a, cardA, endA, lineTok, endB, cardB, b, label] = m
      getClass(a); getClass(b)
      const headOf = (t) => t === '<|' || t === '|>' ? 'triangle' : t === '*' ? 'diamond' : t === 'o' ? 'odiamond' : t === '<' || t === '>' ? 'arrow' : 'none'
      let lab = cleanLabel(label ?? '')
      if (cardA || cardB) lab = [cardA ? cardA : '', lab, cardB ? cardB : ''].filter(Boolean).join(' · ')
      d.edges.push({ from: classId(a), to: classId(b), label: lab, style: lineTok === '..' ? 'dotted' : 'solid', head: headOf(endB), tail: headOf(endA) })
      continue
    }
    if ((m = /^([\w.$`~-]+)\s*:\s*(.+)$/.exec(line))) { addMember(getClass(m[1]), m[2]); continue }
    if ((m = /^([\w.$`~-]+)$/.exec(line))) { getClass(m[1]).explicit = true; continue }
    d.errors.push('could not read: ' + line.slice(0, 60))
  }
  return d
}

const classId = (name) => name.replace(/`/g, '').replace(/~.*$/, '')
const classLabel = (name) => name.replace(/`/g, '').replace(/~([^~]+)~/g, '<$1>')

// ---------- sequence ----------

const SEQ_ARROWS = ['<<-->>', '<<->>', '-->>', '->>', '-->', '->', '--x', '-x', '--)', '-)']
const SEQ_KINDS = new Set(['participant', 'actor', 'boundary', 'control', 'entity', 'database', 'collections', 'queue'])

export function parseSequence(src) {
  const d = { type: 'sequence', title: '', participants: [], items: [], errors: [], autonumber: false }
  const index = new Map()
  const ensure = (id, label, kind) => {
    let p = index.get(id)
    if (!p) { p = { id, label: label ?? id, kind: kind ?? 'participant' }; index.set(id, p); d.participants.push(p) }
    else { if (label) p.label = label; if (kind) p.kind = kind }
    return p
  }
  const blocks = []
  for (const raw of src.split('\n')) {
    let line = stripComment(raw).trim()
    if (!line || line === 'sequenceDiagram') continue
    let m
    if ((m = /^title\s*:?\s*(.*)$/.exec(line))) { d.title = cleanLabel(m[1]); continue }
    if (line === 'autonumber' || line.startsWith('autonumber ')) { d.autonumber = true; continue }
    line = line.replace(/^(create|destroy)\s+/, (all, w) => (w === 'destroy' ? '' : '')).trim()
    if (!line) continue
    if ((m = /^(participant|actor|boundary|control|entity|database|collections|queue)\s+([^\s]+?)(?:@\{.*\})?(?:\s+as\s+(.+))?$/.exec(line))) {
      ensure(m[2], m[3] ? cleanLabel(m[3]) : undefined, SEQ_KINDS.has(m[1]) ? m[1] : 'participant'); continue
    }
    if (/^(activate|deactivate|destroy|links?|properties|details)\b/.test(line)) continue
    if ((m = /^box\b(.*)$/.exec(line))) { blocks.push('box'); continue }
    if ((m = /^(loop|alt|opt|par|critical|break|rect)\b\s*(.*)$/.exec(line))) {
      blocks.push(m[1])
      if (m[1] !== 'rect') d.items.push({ t: 'start', kind: m[1], label: cleanLabel(m[2]) })
      else d.items.push({ t: 'start', kind: 'rect', label: '' })
      continue
    }
    if ((m = /^(else|and|option)\b\s*(.*)$/.exec(line))) { d.items.push({ t: 'else', kind: m[1], label: cleanLabel(m[2]) }); continue }
    if (line === 'end') {
      const b = blocks.pop()
      if (b && b !== 'box') d.items.push({ t: 'end' })
      continue
    }
    if ((m = /^note\s+(left of|right of|over)\s+([^:]+):\s*(.*)$/i.exec(line))) {
      const over = m[2].split(',').map(s => s.trim()).filter(Boolean)
      for (const id of over) ensure(id)
      d.items.push({ t: 'note', side: m[1].toLowerCase(), over, text: cleanLabel(m[3]) })
      continue
    }
    let matched = false
    for (const arrow of SEQ_ARROWS) {
      const at = findArrow(line, arrow)
      if (at < 0) continue
      const from = line.slice(0, at).trim()
      let rest = line.slice(at + arrow.length)
      rest = rest.replace(/^[+-]/, '')
      const colon = rest.indexOf(':')
      const to = (colon >= 0 ? rest.slice(0, colon) : rest).trim()
      const label = colon >= 0 ? cleanLabel(rest.slice(colon + 1)) : ''
      if (!from || !to) break
      ensure(from); ensure(to)
      d.items.push({
        t: 'msg', from, to, label,
        style: arrow.includes('--') ? 'dotted' : 'solid',
        head: arrow.endsWith('x') ? 'cross' : arrow.endsWith(')') ? 'open' : arrow.endsWith('>>') ? 'arrow' : 'none',
        tail: arrow.startsWith('<<') ? 'arrow' : 'none',
      })
      matched = true
      break
    }
    if (!matched) d.errors.push('could not read: ' + line.slice(0, 60))
  }
  while (blocks.length) { if (blocks.pop() !== 'box') d.items.push({ t: 'end' }) }
  return d
}

function findArrow(line, arrow) {
  // first occurrence not inside the label (before the first ':')
  const colon = line.indexOf(':')
  const at = line.indexOf(arrow)
  if (at < 0 || (colon >= 0 && at > colon)) return -1
  // make sure a longer arrow is not what we matched the tail of
  if (arrow === '->' && (line[at - 1] === '-' || line[at + 2] === '>')) return -1
  if (arrow === '-->' && line[at + 3] === '>') return -1
  if (arrow === '-x' && line[at - 1] === '-') return -1
  if (arrow === '-)' && line[at - 1] === '-') return -1
  if (arrow === '->>' && (line[at - 1] === '-' || line[at - 1] === '<')) return -1
  return at
}
