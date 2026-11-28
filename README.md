# project-diagram

A Claude Code mod for viewing a project's design and architecture inside the Claude Code terminal. It draws the project's diagrams natively, as boxes, arrows and labels made of terminal glyphs. There is no mermaid renderer, browser or image pipeline. You can scroll a diagram in both directions, drill from one layer to the next (C4 context → containers → components → classes/flows), and ask questions about the architecture without leaving the pane.

```
1: System context  2: ▸·Containers  3: ··Commerce API components  4: ···Order model  5: ···Checkout flow
System context › Containers  C4 container · 11 elements · 11 relations
● Commerce API  «container» [Go] Carts, orders, catalog, checkout   ⏎ open: Commerce API components
    ╭┄ Shop Platform ┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄╮
    ┆   ┌────────────────────────────┐                     ┆
    ┆   │    «container: Next.js»    │                     ┆
    ┆   │         Storefront         │                     ┆
    ┆   └──────────────┬─────────────┘                     ┆
    ┆                  │ Calls [JSON]                      ┆
    ┆                  ▼                                   ┆
    ┆   ┏━━━━━━━━━━━━━━━━━━━━━━━━━━⊞━┓                     ┆
    ┆   ┃      «container: Go»       ┃                     ┆
    ┆   ┃        Commerce API        ┃                     ┆
    ┆   ┗━━━━━━┯━━━━━━━━━━━━━┯━━━━━━━┛                     ┆
Ask: a question about this architecture
h: ←  j: ↓  k: ↑  l: →  n: next box  o: open  u: up  a: ask  g: generate  r: reload
```

## Install (local)

```bash
claude --plugin-dir /path/to/project-diagram
```

Run it from the project you want to inspect. The mod always shows the current session's project. It works best with the fullscreen terminal UI (`/tui fullscreen`), where the pane docks beside the transcript at full height. Needs Claude Code 2.1.287 or later.

## Commands

| Command | What it does |
|---|---|
| `/diagram` | Open the viewer pane for this project |
| `/diagram wide` | Draw the viewer at full terminal width, as a row in the transcript |
| `/diagram generate` | Have Claude explore the code and write layered diagrams (see below) |
| `/diagram reload` | Re-read diagrams from disk |
| `/diagram close` | Close the pane |

## Where diagrams come from

1. **Generated layers**: `<project>/.claude/project-diagram/index.json` plus `layers/*.mmd`. `/diagram generate` asks Claude to explore the codebase and call the mod's `write_layer` tool once per layer. Each call validates the mermaid, links the layer to its parent element, and sends back a text rendering so Claude can fix problems. Layers show up in the pane as they are written.
2. **Existing mermaid in the project**: if there are no generated layers, the mod scans tracked files (`git ls-files`, or a shallow walk) for `*.mmd` / `*.mermaid` files and ` ```mermaid ` blocks in Markdown. Each block becomes a layer, titled by the nearest heading.
3. **Nothing found**: the pane offers to generate diagrams (`g`).

Layouts are cached in `<project>/.claude/project-diagram/layout-cache.json`, keyed by diagram content.

### Supported mermaid

- `flowchart` / `graph`: every direction, node shapes, `subgraph`, labeled, dotted, thick and invisible links, chains and `&`
- `C4Context`, `C4Container`, `C4Component`, `C4Dynamic`, `C4Deployment`: people, systems, containers and components (`Db`, `Queue` and `_Ext` variants), boundaries, `Rel*`
- `classDiagram`: members, `<<stereotypes>>`, namespaces, inheritance, composition, aggregation, dependency, realization, cardinalities
- `sequenceDiagram`: participants and actors, every arrow type, `autonumber`, notes, `alt`/`else`/`opt`/`loop`/`par`/`critical`/`break` frames

Other diagram types are skipped and listed.

### Layers and drill-down

Layers form a tree. A box with a `⊞` marker has a deeper layer: select it and press `⏎` (or click it a second time) to open it. `⌫` or `u` goes back up. Number keys switch layers using the tabs at the top. A layer finds its parent in one of these ways:

- generated layers: `parent_layer` / `parent_node` given to `write_layer`
- a comment in the mermaid: `%% parent: <layer title or id> / <element alias>`
- inference: a C4 container diagram whose boundary is named after a system in a context diagram, and so on

## Colors

Colors carry meaning, and each one means the same thing on every layer:

- **Module hue**: a top-level element, or any element with its own drill-down layer, gets its own hue. Leaf elements take the hue of the module they belong to in the layer above: components of one container share that container's color, and a boundary drawn for an upper-layer element uses that element's color.
- **Element kind**: people `☺` (soft tint, round box), systems (heavy border), containers (single), components (rounded), databases (cylinder rim), queues (double sides), external systems (gray, dashed), decisions (diamond corners).
- **Selection**: the selected box gets a bold border. Its incoming and outgoing relations and their labels light up, and everything else dims.

## Controls

| Where | Keys and mouse |
|---|---|
| Diagram (after clicking it) | drag or `←↑↓→`/`hjkl` to pan (Shift for a page), Tab/`n`/`p` to step through boxes, `⏎`/`d` to open, `⌫`/`u` to go up, `f` to center the selection, `0` for the top-left, `1`-`9` for layers, `a` to ask |
| Pane | `h j k l` pan, `n` next box, `o` open, `u` up, `a` focus Ask, `x` expand the answer, `m`/`b` page through a long answer, `g` generate, `r` reload; the mouse wheel scrolls the diagram |

## Ask box

Type a question about the architecture and press Enter. The answer appears inside the pane. Behind the scenes:

1. A fast model picks up to 6 relevant files from the repo listing. It also reads the `sources` recorded for the selected element.
2. A stronger model answers from every layer's mermaid source, those file excerpts, the current layer and selection, and the last few questions and answers.

Press Enter on an empty Ask line to cancel a question that's in progress.

## Development

```bash
claude plugin validate .
claude plugin test .           # parser, layout, model, pane, tool, ask and viewer tests
claude --plugin-dir .          # then /diagram; examples/shop-architecture.md is a demo
```

Layout of the code:

- `hooks/register.js`: hooks (command, tool, pane render, messages, wheel), loading, the Ask flow
- `hooks/viewer.js`: the interactive `Client` viewport (pan, select, keys, scrollbars)
- `hooks/lib/parse.js`: native mermaid parser
- `hooks/lib/layout.js`: layered layout with nested clusters, A* orthogonal edge routing, label placement, sequence layout
- `hooks/lib/canvas.js`: scene → colored glyph raster
- `hooks/lib/model.js`: layer tree, parent inference, cross-layer hue assignment

## Limitations

- A docked pane can take at most 45% of the terminal width; use `/diagram wide` for the full width.
- Very large layers (past roughly 200 elements) fall back to a non-interactive view; split them into child layers.
- Mermaid styling directives (`classDef`, `style`, `linkStyle`) are ignored. Color is assigned by meaning instead.
