import { expect, test } from 'claude-code/testing'
import { parseMermaid } from '../lib/parse.js'
import { layoutDiagram } from '../lib/layout.js'
import { rasterize, rasterToText } from '../lib/canvas.js'
import { buildLayers } from '../lib/model.js'

const CONTEXT = `C4Context
title Shop
Person(buyer, "Buyer", "Buys things")
System(shop, "Shop", "Sells things")
System_Ext(pay, "Payments", "Card processor")
Rel(buyer, shop, "Orders from", "HTTPS")
Rel(shop, pay, "Charges", "REST")`

const CONTAINERS = `C4Container
title Shop containers
%% parent: context / shop
Person(buyer, "Buyer")
System_Boundary(shop, "Shop") {
  Container(web, "Web", "React", "Storefront")
  Container(api, "API", "Go", "Orders and carts")
  ContainerDb(db, "DB", "Postgres", "Orders")
}
System_Ext(pay, "Payments")
Rel(buyer, web, "Uses")
Rel(web, api, "Calls", "JSON")
Rel(api, db, "Reads/writes")
Rel(api, pay, "Charges")`

const COMPONENTS = `flowchart LR
  %% parent: Shop containers / api
  subgraph api [API]
    h[HTTP handlers] --> s[Order service]
    s --> r[(Repository)]
  end`

const README = '# Shop\n\n## Context\n\n```mermaid\n' + CONTEXT + '\n```\n\n## Containers\n\n```mermaid\n' + CONTAINERS + '\n```\n'

test('parses and lays out every supported diagram type', async () => {
  for (const src of [CONTEXT, CONTAINERS, COMPONENTS,
    'classDiagram\n  Animal <|-- Dog\n  class Animal {\n    +name\n    +speak()\n  }',
    'sequenceDiagram\n  A->>B: hi\n  B-->>A: hello']) {
    const d = parseMermaid(src)
    expect(d.type === 'unsupported').toBe(false)
    const s = layoutDiagram(d)
    expect(s.w > 5).toBe(true)
    const text = rasterToText(rasterize(s))
    expect(text.length > 20).toBe(true)
  }
})

test('flowchart edges, labels and subgraphs', async () => {
  const d = parseMermaid('flowchart TD\n  A[Start] -->|go| B{Ok?}\n  B -- yes --> C[(Store)]\n  B -.-> D\n  subgraph S [Group]\n    C\n  end')
  expect(d.nodes.map(n => n.id).join(',')).toBe('A,B,C,D')
  expect(d.edges.length).toBe(3)
  expect(d.edges[0].label).toBe('go')
  expect(d.edges[1].label).toBe('yes')
  expect(d.edges[2].style).toBe('dotted')
  expect(d.nodes.find(n => n.id === 'C').kind).toBe('db')
  expect(d.nodes.find(n => n.id === 'C').group).toBe('S')
  const text = rasterToText(rasterize(layoutDiagram(d)))
  expect(text.includes('Start')).toBe(true)
  expect(text.includes('Group')).toBe(true)
  expect(text.includes('▼')).toBe(true)
})

test('layers link by parent hints and share hues with their module', async () => {
  const model = buildLayers([
    { id: 'context', title: 'Context', text: CONTEXT },
    { id: 'containers', title: 'Shop containers', text: CONTAINERS, parent: { layer: 'context', node: 'shop' } },
    { id: 'api', title: 'API components', text: COMPONENTS, parent: { layer: 'containers', node: 'api' } },
  ])
  expect(model.roots.join()).toBe('context')
  expect(model.byId.get('context').childOf.shop.join()).toBe('containers')
  const ctx = model.byId.get('context').diagram
  const cont = model.byId.get('containers').diagram
  const comp = model.byId.get('api').diagram
  const shop = ctx.nodes.find(n => n.id === 'shop')
  const api = cont.nodes.find(n => n.id === 'api')
  // the boundary standing for the shop takes the shop's hue
  expect(cont.groups.find(g => g.id === 'shop').hue).toBe(shop.hue)
  // components of the api share the api's hue
  for (const n of comp.nodes) expect(n.hue).toBe(api.hue)
  // externals are gray, people tinted
  expect(ctx.nodes.find(n => n.id === 'pay').hue).toBe(-1)
  expect(ctx.nodes.find(n => n.id === 'buyer').hue).toBe(-2)
})

for (const surface of ['terminal', 'desktop'] as const)
  test(`pane draws discovered diagrams on ${surface}`, async ($, on) => {
    on('session.start', ($, e) => ({ ...e, cwd: '/repo' }))
    on('command.register', () => ({ value: undefined }))
    on('tool.register', () => ({ value: undefined }))
    on('ui.open', () => ({ value: { isPlaced: true } }))
    on('ui.toast', () => ({ value: undefined }))
    on('session.cwd', () => ({ value: '/repo' }))
    on('process.run', () => ({ value: { exitCode: 0, stdout: 'README.md\nsrc/main.go\n', stderr: '' } }))
    on('fs.exists', ($, e) => ({ value: false }))
    on('fs.stat', () => ({ value: { size: 100, kind: 'file', isLink: false } }))
    on('fs.read', ($, e) => (String(e.path ?? e).endsWith('README.md') ? { value: README } : { deny: 'ENOENT' }))
    on('fs.write', () => ({ value: undefined }))
    await $.session.start({ cwd: '/repo', surface, isInteractive: true })
    await $.command.run({ command: 'diagram', args: '' })
    const ui = await $.ui.mount({ plugin: 'project-diagram', surface, component: 'Pane', requestId: 'diagram',
      props: { title: 'Architecture', bodyColumns: 100, placement: 'dock', isFocused: true, scroll: { bodyRows: 40, offset: 0 }, view: {} } })
    await ui.advance(50)
    await ui.redraw()
    expect(await ui.find({ type: 'Text', text: /Context/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /C4 context/ })).toBeDefined()
    if (surface === 'terminal') {
      const drawn = JSON.stringify(await ui.drawn({ in: 'viewer:README-md-1' }))
      expect(drawn.includes('Buyer')).toBe(true)
      expect(drawn.includes('Shop')).toBe(true)
      // a click selects, the info row names it
      await ui.post({ select: 'shop' }, { in: 'viewer:README-md-1' })
      await ui.redraw()
      expect(await ui.find({ type: 'Text', text: /open: Containers/ })).toBeDefined()
      // a second click drills into the containers layer
      await ui.post({ drill: 'shop' }, { in: 'viewer:README-md-1' })
      await ui.redraw()
      expect(await ui.find({ type: 'Text', text: /C4 container/ })).toBeDefined()
      const inner = JSON.stringify(await ui.drawn({ in: 'viewer:README-md-2' }))
      expect(inner.includes('API')).toBe(true)
      // the tab buttons switch layers
      await ui.press({ key: 'tab:README-md-1' })
      await ui.redraw()
      expect(await ui.find({ type: 'Text', text: /C4 context/ })).toBeDefined()
    }
    await ui.unmount()
  })

function memoryFs(on, files: Record<string, string>) {
  const pathOf = (e) => String(e.path ?? e)
  on('fs.exists', ($, e) => ({ value: pathOf(e) in files }))
  on('fs.read', ($, e) => (pathOf(e) in files ? { value: files[pathOf(e)] } : { deny: 'ENOENT' }))
  on('fs.write', ($, e) => { files[pathOf(e)] = String(e.text); return { value: undefined } })
  on('fs.stat', ($, e) => ({ value: { size: (files[pathOf(e)] ?? '').length, kind: 'file', isLink: false } }))
}

function baseStubs(on) {
  on('clock.now', () => ({ value: 1_800_000_000_000 }))
  on('session.start', ($, e) => ({ ...e, cwd: '/repo' }))
  on('command.register', () => ({ value: undefined }))
  on('tool.register', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.panes', () => ({ value: [{ id: 'diagram', title: 'Architecture', isShown: true, isFocused: true, isPlaced: true }] }))
  on('ui.toast', () => ({ value: undefined }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: 'src/api/main.go\nsrc/web/app.tsx\n', stderr: '' } }))
}

test('write_layer saves layers, links parents and reports problems', async ($, on) => {
  const files: Record<string, string> = {}
  baseStubs(on)
  memoryFs(on, files)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const r1 = await $.tool.call({ tool: 'mcp__project-diagram__write_layer', input: { id: 'context', title: 'Context', mermaid: CONTEXT } })
  expect(String(r1.result)).toContain('Saved layer "context"')
  expect(String(r1.result)).toContain('Rendered')
  const r2 = await $.tool.call({ tool: 'mcp__project-diagram__write_layer', input: { id: 'containers', mermaid: CONTAINERS, parent_layer: 'context', parent_node: 'nope' } })
  expect(String(r2.result)).toContain('parent_node "nope" is not an alias')
  const bad = await $.tool.call({ tool: 'mcp__project-diagram__write_layer', input: { id: 'x', mermaid: 'pie\n "a": 1' } })
  expect(bad.isError).toBe(true)
  const index = JSON.parse(files['/repo/.claude/project-diagram/index.json'])
  expect(index.layers.map(l => l.id).join()).toBe('context,containers')
  expect(files['/repo/.claude/project-diagram/layers/context.mmd']).toContain('C4Context')
  expect('/repo/.claude/project-diagram/layout-cache.json' in files).toBe(true)
})

test('ask answers inside the pane from diagrams and picked files', async ($, on) => {
  const files: Record<string, string> = {
    '/repo/.claude/project-diagram/index.json': JSON.stringify({ v: 1, layers: [{ id: 'context', title: 'Context', parent: null, sources: { shop: ['src/api/main.go'] } }] }),
    '/repo/.claude/project-diagram/layers/context.mmd': CONTEXT,
    '/repo/src/api/main.go': 'package main // the shop api',
  }
  baseStubs(on)
  memoryFs(on, files)
  const prompts: string[] = []
  on('model.complete', ($, e) => {
    prompts.push(JSON.stringify(e))
    return { value: e.model === 'haiku' ? { isAnswered: true, text: '["src/web/app.tsx"]', usage: {} } : { isAnswered: true, text: 'The **Shop** charges cards through Payments.', usage: {} } }
  })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'diagram', args: '' })
  const ui = await $.ui.mount({ plugin: 'project-diagram', surface: 'terminal', component: 'Pane', requestId: 'diagram',
    props: { title: 'Architecture', bodyColumns: 100, placement: 'dock', isFocused: true, scroll: { bodyRows: 40, offset: 0 }, view: {} } })
  await ui.advance(10)
  await ui.post({ select: 'shop' }, { in: 'viewer:context' })
  await ui.input({ key: 'ask', text: 'How are payments handled?' })
  await ui.advance(10)
  await ui.redraw()
  expect(await ui.find({ type: 'Text', text: /charges cards/ })).toBeDefined()
  const answerCall = prompts.find(p => p.includes('sonnet')) ?? ''
  expect(answerCall).toContain('package main')        // node sources were read
  expect(answerCall).toContain('How are payments handled?')
  expect(answerCall).toContain('C4Context')
  await ui.unmount()
})

test('viewer client: click selects, second click drills, keys pan', async ($, on) => {
  const files: Record<string, string> = {
    '/repo/.claude/project-diagram/index.json': JSON.stringify({ v: 1, layers: [
      { id: 'context', title: 'Context', parent: null },
      { id: 'containers', title: 'Containers', parent: { layer: 'context', node: 'shop' } },
    ] }),
    '/repo/.claude/project-diagram/layers/context.mmd': CONTEXT,
    '/repo/.claude/project-diagram/layers/containers.mmd': CONTAINERS,
  }
  baseStubs(on)
  memoryFs(on, files)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'diagram', args: '' })
  const ui = await $.ui.mount({ plugin: 'project-diagram', surface: 'terminal', component: 'Pane', requestId: 'diagram',
    props: { title: 'Architecture', bodyColumns: 120, placement: 'dock', isFocused: true, scroll: { bodyRows: 50, offset: 0 }, view: {} } })
  await ui.advance(10)
  await ui.redraw()
  // find the Shop box in the client's own rows
  const tree = await ui.drawn({ in: 'viewer:context' })
  const rows: string[] = []
  const walk = (n, acc) => { if (typeof n === 'string') { acc.push(n); return } for (const c of (n?.children ?? [])) walk(c, acc) }
  for (const row of (tree as any).children) { const acc: string[] = []; walk(row, acc); rows.push(acc.join('')) }
  const y = rows.findIndex(r => r.includes('Shop'))
  const x = rows[y].indexOf('Shop')
  expect(y >= 0).toBe(true)
  await ui.pointer({ type: 'down', x, y, button: 'left', in: 'viewer:context' })
  await ui.pointer({ type: 'up', x, y, button: 'left', in: 'viewer:context' })
  await ui.advance(10)
  await ui.redraw()
  expect(await ui.find({ type: 'Text', text: /open: Containers/ })).toBeDefined()
  await ui.pointer({ type: 'down', x, y, button: 'left', in: 'viewer:context' })
  await ui.pointer({ type: 'up', x, y, button: 'left', in: 'viewer:context' })
  await ui.advance(10)
  await ui.redraw()
  expect(await ui.find({ type: 'Text', text: /C4 container/ })).toBeDefined()
  // backspace goes back up, with the parent element selected
  await ui.key({ key: 'backspace', in: 'viewer:containers' })
  await ui.advance(10)
  await ui.redraw()
  expect(await ui.find({ type: 'Text', text: /C4 context/ })).toBeDefined()
  await ui.unmount()
})
