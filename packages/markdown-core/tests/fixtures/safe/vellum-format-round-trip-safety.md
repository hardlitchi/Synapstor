# Round-trip safety

## What this means

Vellum has two ways to edit a document: **source mode** (you edit raw Markdown text directly —
whatever you type is saved byte-for-byte) and **rich mode** (you edit a rendered view; your edits
are converted back to Markdown via `toMarkdown()` before saving).

Rich mode is only offered when `isRoundTripSafe()` returns true for the document — meaning
`fromMarkdown()` (Markdown → blocks) followed by `toMarkdown()` (blocks → Markdown) reproduces the
original content with no meaningful change. If a document contains syntax Vellum's parser doesn't
fully understand, that round trip is lossy: rich-editing it would rewrite parts of the file you
never touched. Vellum detects this ahead of time and falls back to source-only editing for that
document, rather than silently mangling it.

## Why this matters for content you write as an agent

If you (an agent) write a vault document by hand, following [README.md](README.md) and its linked
pages closely means the document *will* be safe for a human to rich-edit afterward in Vellum's UI.
Writing something outside that syntax set doesn't break anything you produce — Vellum still shows
it correctly in source/read mode — but it does silently take rich editing off the table for
whoever edits it next.

## Known causes of round-trip loss (`describeRoundTripLoss()`)

| Cause | What happens on rebuild |
|---|---|
| No front matter | A minimal `---\ntitle: ...\n---` block is added. |
| An `# H1` heading in the body | Moves out of the body into the front matter `title`. |
| A blank line inside what should be one paragraph | Splits into two separate paragraph blocks. |
| A table with 3+ columns | The separator row is rewritten as if it had 2 columns. |
| Column-alignment markers (`:---:`) in a table | The alignment is lost. |
| An image reference (`![alt](path)`) | The path is preserved, but re-serialization may not match byte-for-byte. |
| A vault-internal link written as something other than a clean relative path | Rewritten to a normalized relative path (`./x.md`, `../y.md`). |

None of these make a document invalid — they just mean a human editing it afterward in Vellum will
be working in source mode, not rich mode, until the offending syntax is cleaned up (or simply
accepted).

## Checking it yourself

`isRoundTripSafe(markdown, note)` and `describeRoundTripLoss(markdown)` are the functions Vellum's
UI calls internally. `scripts/format-checker`'s `roundtrip-unsafe` rule surfaces the same signal
from the command line — a warning by default (`--strict` promotes it to an error), since an
unsafe document is not wrong, just less editable.

## Implementation

`frontend/src/composables/useMarkdown.ts` (`isRoundTripSafe()`, `describeRoundTripLoss()`,
`normalizeMarkdown()`).
