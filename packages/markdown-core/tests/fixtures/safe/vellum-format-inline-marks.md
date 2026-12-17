# Inline marks: emphasis, links, WikiLinks, raw HTML

All inline syntax is parsed by a single function, `parseInline()` in
`frontend/src/composables/useMarkdown.ts`, using one combined regular expression. Order in that
expression is priority — see the Pitfalls section.

## Emphasis

| Markdown | Meaning |
|---|---|
| `**bold**` | Bold |
| `*italic*` | Italic |
| `~~strikethrough~~` | Strikethrough |
| `` `code` `` | Inline code |

These do not nest with each other (`**bold *italic* text**` does not produce combined
bold+italic) — Vellum's inline model is a flat list of parts, each with independent
`b`/`i`/`s`/`code` boolean flags, not a tree.

## Standard Markdown links

```markdown
[Display Text](./relative/path.md)
[Display Text](https://external.example.com)
[Display Text](./doc.md#some-heading)
```

Paths are resolved relative to the file they're written in. External URLs (anything matching
`^[a-z]+:`) are left as-is and marked external — they are never rewritten. Paths inside the vault
are always written back as relative Markdown links (`./x.md`, `../y/z.md`) so the same file opens
correctly on GitHub, GitLab, and inside Vellum.

## WikiLinks

```markdown
[[relative/path.md]]
[[relative/path.md|Display Text]]
[[#some-heading]]
```

WikiLink targets are resolved by `resolveWikiPath()` in `frontend/src/composables/usePath.ts`, in
this order, against the set of known paths in the vault:

1. The target as written, or with `.md` appended.
2. The target resolved relative to the current file (and with `.md` appended).
3. The target with a leading `./` or `/` stripped, treated as vault-root-relative.
4. A basename match — if nothing above matched, any known file whose filename (not path) equals
   the target.
5. If none of the above resolve, Vellum falls back to treating the target as a vault-root path
   with `.md` appended, even if no such file exists yet (this becomes a broken-link render, not a
   parse error).

`[[#heading]]` with no path before the `#` links to a heading in the *same* document.

## Inline Badges

```markdown
!badge[Display Text]{color=success style=solid size=sm icon=✨ link=relative/path.md}
!badge[Display Text|color|style|size]
```

Inline badges display visual badges within tables, blockquotes, or paragraphs.

## Raw HTML

A single HTML tag or entity (`<span style="...">`, `&nbsp;`, an HTML comment) written inline is
kept as its own part and re-emitted verbatim. Open and close tags are tracked as separate parts —
Vellum reassembles them into a contiguous HTML string only at render time
(`partsToReadHtml()`), after passing through `sanitizeHtml()` (`useSanitizeHtml.ts`), which strips
`<script>`, `<iframe>`, and `on*` event-handler attributes regardless of what you write.

## Pitfalls

- The combined regex in `parseInline()` tries WikiLinks and standard links before emphasis, and
  bold before italic before strikethrough before inline code, in that fixed order — a string that
  could match more than one pattern takes the first one in that priority list.
- Because WikiLink resolution falls back to "assume it exists," a typo'd `[[path]]` does not fail
  to parse — it silently becomes a broken-link render. Run `scripts/format-checker` (rule
  `wikilink-broken`, see [../README.md](README.md)) to catch this instead of relying on the parser.
- A link that is itself a path to an image/video/audio/PDF file is **not** rendered as a plain
  link — see [media-embeds.md](media-embeds.md).

## Implementation

`frontend/src/composables/useMarkdown.ts` (`parseInline()`, `toMarkdown()`'s `inline()` helper) ·
`frontend/src/composables/usePath.ts` (`resolveWikiPath()`, `resolvePath()`, `relativePath()`) ·
`frontend/src/composables/useSanitizeHtml.ts`.
