# Code fences and Mermaid diagrams

## Code fences

````markdown
```lang
code content
```
````

Fences may use backticks (`` ` ``) or tildes (`~`), three or more characters, and up to 3 leading
spaces of indentation. The closing fence must use the same character and be at least as long as
the opening one.

**Nested fences**: if the code content itself contains a run of backticks, Vellum automatically
opens with a *longer* run of backticks than the longest one appearing inside, so the outer fence
never collides with fenced code written inside it. You do not need to hand-pick a fence length —
write your code content first, and let Vellum's writer (`buildFencedCode()`) pick a safe fence
when the document is rebuilt.

The `lang` tag (the text right after the opening fence, e.g. `mermaid`, `yaml`, `typescript`) is
free text for most languages — it's shown as a label and used for read-time syntax handling. Three
values are treated specially: `mermaid` (see below), `yaml`/`openapi`/`swagger` (see
[openapi.md](openapi.md)), `math` (see [math.md](math.md)), and any fence name registered by a
block plugin (`moc`, `toc`, `backlinks` — see [plugins.md](plugins.md)).

## Mermaid diagrams

````markdown
```mermaid
flowchart TD
  A[Start] --> B[End]
```
````

A code block tagged `mermaid` is rendered as a diagram (`MermaidFigure.vue`) instead of shown as
text, once you leave edit mode. The diagram's colors are pulled from Vellum's own CSS design
tokens at render time (`useMermaid.ts`), so it matches the current theme automatically — you don't
choose diagram colors yourself. Any diagram type mermaid.js supports (flowchart, sequence, class,
state, ER, gantt, and others) works; Vellum does not restrict which mermaid diagram types are
allowed, it only supplies the color scheme.

While editing, the fence is shown as plain text (the mermaid source); it re-renders as a diagram
the next time you return to read mode.

## Pitfalls

- A syntactically invalid mermaid diagram is not caught by `useMarkdown.ts` — it parses fine as a
  code block; the failure shows up only when mermaid itself tries to render it in the browser.
  `scripts/format-checker` does not validate mermaid diagram syntax.
- Code fence content is preserved byte-for-byte; Vellum never reformats code inside a fence.

## Implementation

`frontend/src/composables/useMarkdown.ts` (`parseFenceStart()`, `isFenceEnd()`,
`buildFencedCode()`) · `frontend/src/composables/useMermaid.ts` · `frontend/src/components/editor/MermaidFigure.vue`.
