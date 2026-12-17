# Section embedding (include)

## Syntax

```markdown
<!-- include: guides/yougo.md#用語一覧 -->
<!-- include: specs/api/openapi.yml -->
```

- With a `#heading`, the included content is everything under that heading in the target file, up
  to (not including) the next heading at any level.
- Without a `#heading`, the entire target file's blocks are included.

The Japanese alias `<!-- 埋め込み: ... -->` is also recognized — both spellings compile to the
same block type.

## What it does

This is a *reference*, not a copy: the include is resolved fresh every time the document is
displayed (`resolveInclude()`), reading whatever the target file currently contains. Editing the
source document changes what every document that includes it shows — there is no separate copy to
keep in sync.

If the target content resolves to a code block, the include delegates to whatever that code
block would normally render as — a Mermaid diagram, an OpenAPI endpoint list, or plain code — not
just plain text.

## Pitfalls

- If the target file doesn't exist, or the named heading isn't found in it, the include renders as
  a visibly broken embed rather than failing silently — but only in the app; a Markdown viewer
  outside Vellum (plain GitHub, for instance) shows the raw HTML comment and nothing else, since
  `<!-- ... -->` is just a comment to CommonMark. Don't rely on include content being visible
  outside Vellum.
- A heading name must match exactly (including any trailing punctuation) — there's no fuzzy
  matching.
- An include shows headings, paragraphs, lists, and term lines (plus the code-block delegation
  above). Other blocks in the target section — tables and math among them — are not carried into
  the embed; link to the document instead when those are the point.

## Implementation

`frontend/src/markdown/spec/include.ts` (`INCLUDE_PATTERN`) · `frontend/src/composables/useMarkdown.ts`
(`fromMarkdown()`) · `frontend/src/composables/useInclude.ts` (`resolveInclude()`) ·
`frontend/src/components/editor/IncludeBlock.vue`.
