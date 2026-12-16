# Vellum Markdown format — the source of truth

This is the single reference for the Markdown syntax Vellum's vaults understand. If you are an
AI coding agent (GitHub Copilot, Claude Code, Antigravity, or any other) writing or editing
documents inside a Vellum vault, start here.

**Who this is for**: agents authoring vault content. If you are working on Vellum's own
frontend/backend code, `CLAUDE.md` and `design.md` at the repository root are the primary
references; this directory documents the *product*, not the *codebase* — though it links to the
implementation throughout, because that implementation is the actual source of truth for
behavior, and this prose can drift from it.

## Why a separate reference from the code

Vellum's Markdown handling is not a full CommonMark implementation. `frontend/src/composables/useMarkdown.ts`
says so directly:

> ここは本格的な Markdown パーサーではなく、このアプリが扱う範囲だけを解釈します。

Only the syntax listed below round-trips safely through Vellum's rich editor. Anything else is
preserved as raw text but may not render or edit the way you expect. There was previously no
single place documenting *which* syntax that is — this directory exists to close that gap, and
`scripts/format-checker` exists to catch drift between this text and the implementation
automatically.

## Syntax index

| Syntax | One line | Reference |
|---|---|---|
| Front Matter | YAML block at the top of a note (`title`, `tags`, `owner`, `date`, `category`, `draft`, `layout`, `description`) | [frontmatter.md](frontmatter.md) |
| WikiLink | `[[path]]` or `[[path\|Label]]` | [inline-marks.md](inline-marks.md) |
| Standard link | `[Label](path)` | [inline-marks.md](inline-marks.md) |
| Inline emphasis | `**bold**`, `*italic*`, `~~strikethrough~~`, `` `code` `` | [inline-marks.md](inline-marks.md) |
| Raw HTML | Inline tags and HTML blocks, sanitized before render | [inline-marks.md](inline-marks.md) |
| Headings, lists, tables, task lists, horizontal rule | Standard-looking, Vellum-specific limits apply | [blocks.md](blocks.md) |
| Term line | `- **term** — description` | [blocks.md](blocks.md) |
| GitHub-style alert | `> [!NOTE]` / `[!TIP]` / `[!IMPORTANT]` / `[!WARNING]` / `[!CAUTION]` | [blocks.md](blocks.md) |
| Code fence (incl. nested) | ` ```lang ... ``` ` | [code-and-diagrams.md](code-and-diagrams.md) |
| Mermaid diagram | ` ```mermaid ... ``` ` | [code-and-diagrams.md](code-and-diagrams.md) |
| Math (TeX) | `$$ ... $$`, ` ```math ... ``` `, `$...$`, `` $`...`$ `` | [math.md](math.md) |
| Media auto-embed | A plain link/WikiLink to an image, video, audio, or PDF file | [media-embeds.md](media-embeds.md) |
| OpenAPI embed | A `yaml`/`openapi`/`swagger` code block, or a whole `.yml`/`.yaml` file | [openapi.md](openapi.md) |
| Section embedding (include) | `<!-- include: path#Heading -->` | [include.md](include.md) |
| MOC / TOC / Backlinks | ` ```moc ``` `, ` ```toc ``` `, ` ```backlinks ``` ` | [plugins.md](plugins.md) |
| Round-trip safety | Why some documents can't be rich-edited | [round-trip-safety.md](round-trip-safety.md) |

## How to verify what you wrote

```bash
npx tsx scripts/format-checker/src/cli.ts check <path-to-vault-or-file>
```

See `skills/vellum-format-checker/SKILL.md` for the full usage and rule reference. The checker
does not replace this document — it catches a subset of mistakes mechanically (broken syntax,
type mismatches in front matter, legacy syntax from outdated guidance). Most of what makes a
document *good* Vellum content is still a matter of reading the sections below.

## Relationship between this text and the implementation

Same split as `design.md` and `tokens.css`: **the implementation is the actual behavior, this
text is why it behaves that way.** Each page below ends with an "Implementation" pointer. When
the implementation and this text disagree, the implementation wins — and that disagreement is a
bug in this document, worth fixing.

A handful of syntaxes (front matter fields, the term line, GitHub alerts, include) have their
defining data lifted out of the parser and into `frontend/src/markdown/spec/`, specifically so
that this documentation and `scripts/format-checker`'s rules can reference the same source instead
of three independent copies. The rest (WikiLinks, tables, nested code fences, etc.) are still
defined only inline in `useMarkdown.ts`'s regular expressions — see that file's own comment for
why extending them requires editing both `fromMarkdown()` and `toMarkdown()`.
