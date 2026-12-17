# MOC / TOC / Backlinks (block plugins)

These three are built on Vellum's block plugin framework (`frontend/src/plugins/`), which is
extensible — a Vellum deployment could register additional fence names beyond these three. This
page documents the three that ship built in.

## Two equivalent forms

Each of these can be written as a fenced code block using its fence name as the language tag, or
(MOC only) as an HTML comment:

````markdown
```moc
folder: guides
style: cards
sort: title
```
````

```markdown
<!-- moc: type: backlinks
style: list -->
```

The comment form only applies to MOC; TOC and backlinks are fence-only.

## MOC (Map of Content)

Auto-generates a list of notes matching a query — by folder, tag, or backlinks — rendered as
cards, a list, or a tree.

| Parameter | Values |
|---|---|
| `type` | `query` \| `backlinks` \| `auto-index` |
| `folder` | a folder path |
| `tag` / `tags` | one or more `#tag` values |
| `depth` | integer |
| `style` | `cards` \| `list` \| `tree` |
| `sort` | `title` \| `updated_at` |
| `order` | `asc` \| `desc` |
| `limit` | integer |
| `exclude` | list of paths to skip |
| `title` | override the block's displayed heading |

## TOC (table of contents)

````markdown
```toc
```
````

Renders an auto-generated table of contents from the current document's own headings. Takes no
required parameters.

## Backlinks

````markdown
```backlinks
style: list
```
````

Lists notes that link to the current document — via either a WikiLink or a standard Markdown link
— found by scanning the vault, not by a maintained index. Renaming or deleting the current
document does not require updating anything in the notes that link to it.

## Badge

````markdown
```badge
- text: New
  color: success
  style: solid
- text: v1.0
  color: info
  style: outline
```
````

Renders customizable visual badges using Vellum's design tokens.

| Parameter | Values | Description |
|---|---|---|
| `text` | string | The text displayed inside the badge (Required) |
| `color` | `accent` \| `success` \| `warning` \| `danger` \| `info` \| `gray` | The theme color preset (Default: `accent`) |
| `style` | `solid` \| `outline` \| `light` | Visual style variation (Default: `solid`) |
| `size` | `sm` \| `md` \| `lg` | Badge size (Default: `md`) |
| `icon` | string | Optional emoji to display to the left of the text |
| `link` | string | Optional URL or internal note path. Clicking will navigate |

Alternatively, you can specify alignment:

````markdown
```badge
align: center
badges:
  - text: Draft
    color: warning
  - text: Public
    color: success
```
````

### Inline Badge Syntax (For Tables, Blockquotes, and Paragraphs)

You can also use inline badges inside markdown table cells, blockquotes, or regular text:

```markdown
| Feature | Status | Priority |
|---|---|---|
| Auth Module | !badge[Completed]{color=success style=solid} | !badge[High]{color=danger style=light} |
| Badge Plugin | !badge[In Progress|warning|outline|sm] | !badge[Medium]{color=info} |
```

**Syntax variations:**
- Key-Value Attributes: `!badge[Text]{color=success style=solid size=sm icon=✨ link=path/to/note.md}`
- Pipe Positional Notation: `!badge[Text|color|style|size]` (e.g. `!badge[v1.0|info|outline|sm]`)
- Simple Text: `!badge[Draft]`

Block badges can also be nested inside blockquotes (`> ```badge ... ``` `).

## Chart

Renders interactive data charts (bar, line, pie, doughnut, area) using Vellum design tokens and safe SVG rendering. Data can be provided inline or via vault file path (`src`).

````markdown
```chart
type: bar
title: Monthly Active Users
src: data/metrics.csv
x: month
y: [users, revenue]
unit: 万円
stacked: false
```
````

| Parameter | Values | Description |
|---|---|---|
| `type` | `bar` \| `line` \| `pie` \| `doughnut` \| `area` | Chart visualization type (Default: `bar`) |
| `src` | string | Vault relative file path to CSV/TSV/JSON data |
| `data` | string | Inline CSV/TSV/JSON data string |
| `format` | `csv` \| `tsv` \| `json` \| `auto` | Data format explicit override |
| `x` | string \| number | Category field name or column index |
| `y` | string \| number \| array | Numerical value field name(s) or column index(es) |
| `title` | string | Optional chart title heading |
| `unit` | string | Value unit label (e.g. `万円`, `%`, `pts`) |
| `stacked` | boolean | Stacked layout flag for bar and area charts (Default: `false`) |
| `legend` | boolean | Display legend flag (Default: `true`) |
| `maxPoints` | integer | Maximum points threshold before LTTB downsampling (Default: `1000`) |
| `interpolateNulls` | boolean | Linear interpolation flag for missing values (`N/A`/`null`) |

## Extending this list

New block plugins are registered in `frontend/src/plugins/index.ts`; the authoring guide for
writing one is `frontend/src/plugins/README.md`. If your vault (or a fork of Vellum) registers a
custom plugin, document its fence name and parameters here.

## Implementation

`frontend/src/plugins/registry.ts`, `frontend/src/plugins/types.ts` (framework) ·
`frontend/src/plugins/builtin/mocPlugin.ts`, `tocPlugin.ts`, `backlinksPlugin.ts`, `badgePlugin.ts`, `chartPlugin.ts` · `frontend/src/components/editor/ChartBlock.vue`.

