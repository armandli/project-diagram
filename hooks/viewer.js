// Diagram viewport: a Client module on the drawing thread (no `$`).
// Pans with drag / arrows / hjkl, selects with a click or Tab, opens a box's
// child layer with Enter or a second click, and posts each choice to hooks.
//
// props: { scene, sceneKey, sel, cmd: { n, dx, dy, sel?, next?, home?, center? }, hint }

import { rasterize, viewportRuns } from './lib/canvas.js'

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v))

function geometry(props, surface, s) {
  const scene = props.scene
  const cols = Math.max(10, surface.columns || props.cols || 80)
  const rows = Math.max(3, surface.rows || props.rows || 20)
  const needH = scene.w > cols
  const needV = scene.h > rows - (needH ? 1 : 0)
  const viewCols = cols - (needV ? 1 : 0)
  const viewRows = rows - (scene.w > viewCols ? 1 : 0)
  const maxX = Math.max(0, scene.w - viewCols)
  const maxY = Math.max(0, scene.h - viewRows)
  const ox = scene.w < viewCols ? Math.floor((viewCols - scene.w) / 2) : 0
  return { cols, rows, viewCols, viewRows, maxX, maxY, ox, hbar: scene.w > viewCols, vbar: scene.h > viewRows }
}

function selectable(scene) {
  return scene.nodes.filter(n => !n.mirror && n.k !== 'note').slice().sort((a, b) => a.y - b.y || a.x - b.x)
}

function reveal(s, scene, g, id) {
  const n = scene.nodes.find(x => x.id === id)
  if (!n) return s
  let { vx, vy } = s
  if (n.x < vx) vx = n.x - 2
  if (n.x + n.w > vx + g.viewCols) vx = n.x + n.w - g.viewCols + 2
  if (n.y < vy) vy = n.y - 1
  if (n.y + n.h > vy + g.viewRows) vy = n.y + n.h - g.viewRows + 1
  return { ...s, vx: clamp(vx, 0, g.maxX), vy: clamp(vy, 0, g.maxY) }
}

function centerOn(s, scene, g, id) {
  const n = scene.nodes.find(x => x.id === id)
  if (!n) return s
  return { ...s, vx: clamp(Math.round(n.x + n.w / 2 - g.viewCols / 2), 0, g.maxX), vy: clamp(Math.round(n.y + n.h / 2 - g.viewRows / 2), 0, g.maxY) }
}

function step(s, scene, g, dir) {
  const list = selectable(scene)
  if (!list.length) return s
  let i = list.findIndex(n => n.id === s.sel)
  i = i < 0 ? (dir > 0 ? 0 : list.length - 1) : (i + dir + list.length) % list.length
  return reveal({ ...s, sel: list[i].id }, scene, g, list[i].id)
}

const Viewer = (props, surface) => {
  const { Box, Text } = surface.elements
  const scene = props.scene ?? { w: 1, h: 1, nodes: [], edges: [], groups: [] }
  let s = surface.state
  if (s === undefined) {
    s = { vx: 0, vy: 0, sel: props.sel ?? null, lastCmd: props.cmd?.n ?? 0, drag: null, ref: { props } }
    surface.setState(s)
    surface.onPointer((ev) => {
      const cur = surface.state ?? s
      const p = cur.ref.props
      const sc = p.scene
      const g = geometry(p, surface, cur)
      if (ev.type === 'down' && (ev.button ?? 'left') === 'left') {
        surface.setState({ ...cur, drag: { x: ev.x, y: ev.y, vx: cur.vx, vy: cur.vy, moved: false } })
        return
      }
      if (ev.type === 'move' && cur.drag && ev.button) {
        const dx = ev.x - cur.drag.x, dy = ev.y - cur.drag.y
        if (!dx && !dy && !cur.drag.moved) return
        surface.setState({ ...cur, vx: clamp(cur.drag.vx - dx, 0, g.maxX), vy: clamp(cur.drag.vy - dy, 0, g.maxY), drag: { ...cur.drag, moved: true } })
        return
      }
      if (ev.type === 'up' && cur.drag) {
        const moved = cur.drag.moved
        let next = { ...cur, drag: null }
        if (!moved && ev.x < g.viewCols && ev.y < g.viewRows) {
          const cx = cur.vx + ev.x - g.ox, cy = cur.vy + ev.y
          const hit = sc.nodes.filter(n => n.k !== 'note' && cx >= n.x && cx < n.x + n.w && cy >= n.y && cy < n.y + n.h).pop()
          const id = hit ? (hit.mirror ?? hit.id) : null
          if (id && id === cur.sel) surface.post({ drill: id })
          else { next = { ...next, sel: id }; surface.post({ select: id }) }
        }
        surface.setState(next)
      }
    })
    surface.onKey((k) => {
      const cur = surface.state ?? s
      const p = cur.ref.props
      const sc = p.scene
      const g = geometry(p, surface, cur)
      const big = Boolean(k.shift)
      const pan = (dx, dy) => surface.setState({ ...cur, vx: clamp(cur.vx + dx, 0, g.maxX), vy: clamp(cur.vy + dy, 0, g.maxY) })
      const key = k.key
      if (key === 'left' || key === 'h') return pan(big ? -g.viewCols + 4 : -4, 0)
      if (key === 'right' || key === 'l') return pan(big ? g.viewCols - 4 : 4, 0)
      if (key === 'up' || key === 'k') return pan(0, big ? -g.viewRows + 2 : -2)
      if (key === 'down' || key === 'j') return pan(0, big ? g.viewRows - 2 : 2)
      if (key === 'pageup') return pan(0, -g.viewRows + 2)
      if (key === 'pagedown' || key === ' ') return pan(0, g.viewRows - 2)
      if (key === 'home' || key === '0') return surface.setState({ ...cur, vx: 0, vy: 0 })
      if (key === 'end') return surface.setState({ ...cur, vx: g.maxX, vy: g.maxY })
      if (key === 'tab' || key === 'n' || key === 'p') {
        const next = step(cur, sc, g, (key === 'p' || (key === 'tab' && k.shift)) ? -1 : 1)
        surface.setState(next)
        surface.post({ select: next.sel })
        return
      }
      if (key === 'escape') return
      if ((key === 'return' || key === 'enter' || key === 'd') && cur.sel) return surface.post({ drill: cur.sel })
      if (key === 'backspace' || key === 'u') return surface.post({ up: true })
      if (key === 'f' || key === 'c') return cur.sel ? surface.setState(centerOn(cur, sc, g, cur.sel)) : undefined
      if (key === 'x' || key === 'delete') { surface.setState({ ...cur, sel: null }); surface.post({ select: null }); return }
      if (/^[1-9]$/.test(key)) return surface.post({ layer: Number(key) })
      if (key === 'a' || key === '/' || key === '?') return surface.post({ ask: true })
    })
  }
  s.ref.props = props
  const g = geometry(props, surface, s)
  // commands from the hooks (buttons, wheel, selection made elsewhere)
  if (props.cmd && props.cmd.n !== s.lastCmd) {
    const c = props.cmd
    let next = { ...s, lastCmd: c.n }
    if (c.dx || c.dy) next = { ...next, vx: clamp(next.vx + (c.dx ?? 0), 0, g.maxX), vy: clamp(next.vy + (c.dy ?? 0), 0, g.maxY) }
    if (c.home) next = { ...next, vx: 0, vy: 0 }
    if ('sel' in c) next = c.sel ? reveal({ ...next, sel: c.sel }, scene, g, c.sel) : { ...next, sel: null }
    if (c.next) { next = step(next, scene, g, c.next); surface.post({ select: next.sel }) }
    if (c.center && next.sel) next = centerOn(next, scene, g, next.sel)
    surface.setState(next)
    s = next
  }
  // clamp after resizes
  const vx = clamp(s.vx, 0, g.maxX), vy = clamp(s.vy, 0, g.maxY)

  // rasterize once per scene + selection
  const key = (props.sceneKey ?? '') + '|' + (s.sel ?? '')
  if (!s.ref.cache || s.ref.cache.key !== key) s.ref.cache = { key, raster: rasterize(scene, { sel: s.sel }) }
  const r = s.ref.cache.raster

  const rows = viewportRuns(r, vx - g.ox, vy, g.viewCols, g.viewRows)
  const styleProps = (sid) => {
    const st = r.styles[sid] ?? {}
    const o = {}
    if (st.c) o.color = st.c
    if (st.b) o.bold = true
    if (st.d) o.dimColor = true
    if (st.i) o.inverse = true
    return o
  }
  // scrollbars
  const vThumb = g.vbar ? { size: Math.max(1, Math.round(g.viewRows * g.viewRows / scene.h)), at: 0 } : null
  if (vThumb) vThumb.at = Math.round((vy / Math.max(1, g.maxY)) * (g.viewRows - vThumb.size))
  const lines = rows.map((runs, y) => {
    const kids = runs.map(([t, sid], k) => Text({ key: String(k), ...styleProps(sid), children: [t] }))
    if (vThumb) {
      const on = y >= vThumb.at && y < vThumb.at + vThumb.size
      kids.push(Text({ key: 'vbar', color: on ? 'suggestion' : undefined, dimColor: on ? undefined : true, children: [on ? '┃' : '│'] }))
    }
    return Text({ key: 'r' + y, mono: true, wrap: 'truncate', children: kids })
  })
  if (g.hbar) {
    const size = Math.max(1, Math.round(g.viewCols * g.viewCols / scene.w))
    const at = Math.round((vx / Math.max(1, g.maxX)) * (g.viewCols - size))
    const pos = ' ' + (vx + 1) + '-' + Math.min(scene.w, vx + g.viewCols) + '/' + scene.w + ' '
    let bar = '─'.repeat(at) + '━'.repeat(size) + '─'.repeat(Math.max(0, g.viewCols - at - size))
    lines.push(Text({
      key: 'hbar', mono: true, wrap: 'truncate', children: [
        Text({ key: 'a', dimColor: true, children: [bar.slice(0, at)] }),
        Text({ key: 'b', color: 'suggestion', children: [bar.slice(at, at + size)] }),
        Text({ key: 'c', dimColor: true, children: [bar.slice(at + size, Math.max(at + size, g.viewCols - pos.length))] }),
        Text({ key: 'd', dimColor: true, children: [g.viewCols > pos.length + 4 ? pos : ''] }),
      ],
    }))
  }
  return Box({ flexDirection: 'column', width: '100%', height: '100%', overflow: 'hidden', children: lines })
}

export default Viewer
