# Block-level syntax

Standard-looking block syntax with Vellum-specific behavior, plus two Vellum-specific block types
(the term line and GitHub-style alerts).

## Headings

```markdown
# Document Title
## Section
###### Deepest supported level
```

A single leading `#` on its own line is treated specially: it becomes the note's `title` (front
matter), not a heading block in the body. `##` through `######` (levels 2–6) become heading
blocks. There is no implementation limit deeper than `######` per se — CommonMark itself stops at
6 — but Vellum's own vault-authoring guidance (`skills/vellum-docs-manager`) recommends staying at
two levels for readability and to keep tables of contents flat. That's a house-style
recommendation, not a parser constraint.

## Paragraphs, lists, task lists

Standard `- item` / `1. item` lists, with `- [ ]` / `- [x]` for task list items. Indentation is
counted in units of 2 spaces per level (a tab counts as 2 spaces). Numbered lists renumber
automatically on write — the number you type is not preserved, only the ordering.

A blank line inside what looks like one paragraph splits it into two separate paragraph blocks —
see [round-trip-safety.md](round-trip-safety.md) for why this matters when editing existing
documents.

## Tables

```markdown
| Header 1 | Header 2 |
| --- | --- |
| a | b |
```

Vellum's table model is strictly two columns internally. Tables with three or more columns, or
with column-alignment markers (`:---:`), parse fine for *display* but lose that information the
moment the document is rebuilt through the rich editor — the round-trip check
(`isRoundTripSafe()`) will mark such a document unsafe and Vellum falls back to source-only
editing for it.

## Horizontal rule

Any line of three or more `-`, `*`, or `_` characters on its own (`---`, `***`, `___`).

## Term line

```markdown
- **Term** — One-sentence definition.
```

A bullet, immediately followed by a bold term, then an em dash (`—`; en dash `–` and hyphen `-`
are also accepted), then the definition. This is the format Vellum's sample vault glossary
(`guides/yougo.md`) uses, and the only format the parser recognizes as a distinct term block
(`Block.type === 'i'`) rather than a plain list item.

⚠️ **Do not use** `: term :: definition` — this was previously (incorrectly) documented in
`skills/vellum-docs-manager` and `skills/vellum-vault-creator`. Vellum's parser does not recognize
it; it round-trips as an ordinary paragraph, and `scripts/format-checker`'s
`term-line-legacy-syntax` rule flags it if it appears in a vault.

## GitHub-style alerts

```markdown
> [!NOTE]
> Highlights information readers should notice even when skimming.
```

The first line inside a blockquote may be exactly `[!NOTE]`, `[!TIP]`, `[!IMPORTANT]`,
`[!WARNING]`, or `[!CAUTION]` (case-insensitive) to turn the quote into a typed alert box instead
of a plain quote. Anything after the closing `]` on that same line becomes the start of the alert
body. The body — including nested headings, lists, and code blocks — is parsed recursively as its
own document and stored as `Block.children`.

Any other blockquote (no `[!...]` marker, or a marker with an unrecognized name) is rendered as a
plain quote.

## Implementation

`frontend/src/composables/useMarkdown.ts` (`fromMarkdown()`/`toMarkdown()`) ·
`frontend/src/markdown/spec/blocks.ts` (`TERM_LINE_PATTERN`, `formatTermLine`) ·
`frontend/src/markdown/spec/alerts.ts` (`ALERT_TYPES`, `alertPattern`) ·
`frontend/src/components/editor/BlockRenderer.vue` (alert icons/titles).
