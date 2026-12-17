# YAML Front Matter

The source of truth for which keys Vellum recognizes is `frontend/src/markdown/spec/frontmatter.ts`
(`FRONTMATTER_FIELDS`), consumed by `useMarkdown.ts`'s `fromMarkdown()`/`toMarkdown()`.

## Syntax

```markdown
---
title: Document Title
tags:
  - "#design"
  - "#spec"
owner: team-or-author
date: 2026-08-06
category: guide
draft: false
description: Concise overview of this document.
---
```

## Known fields

| Key | Type | Notes |
|---|---|---|
| `title` | string | Falls back to an `# H1` heading in the body, or the note's existing title, if omitted. |
| `type` | string | OKF (Open Knowledge Format) document type. One of the standard types or a custom type in lowercase kebab-case — see [OKF vocabulary](#okf-vocabulary) below. |
| `tags` | string array, or a comma-separated string | Each tag is normalized to start with `#` on read. |
| `owner` | string | `author` is accepted as an alias when reading; if both are present, `owner` wins regardless of order. Vellum always writes `owner`, so saving through the rich editor renames `author:` to `owner:` in that document. |
| `date` | string | Not parsed as a date type — stored and round-tripped as text. |
| `category` | string | Free text. A loose grouping for people (e.g. `guide`, `spec`); unlike `type` it plays no part in OKF validation. |
| `draft` | boolean | Accepts `true`/`false` as YAML booleans or as the bare strings `"true"`/`"false"`; anything else is kept as a string as-is. |
| `layout` | string | Free text. |
| `description` | string | Free text. |

Any other key is preserved under `Note.extraFrontmatter` and written back unchanged — Vellum never
silently drops a YAML key it doesn't recognize.

## OKF vocabulary

This section is the written definition of Vellum's OKF ontology. The source of truth for the
standard types and their meaning is `shared/okf/constants.ts` (`STANDARD_OKF_TYPES`,
`OKF_TYPE_DEFINITIONS`); the table below mirrors it. Validation lives in `shared/okf/validator.ts`.

### Standard types

| `type` | Label | Meaning |
|---|---|---|
| `concept` | 概念 | A single concept, term or idea. The default suggestion when `type` is missing. |
| `architecture` | 構成 | How a system or its components fit together. |
| `table` | 表定義 | A database table or data structure definition. |
| `metric` | 指標 | A KPI or other metric, with its definition and how it is computed. |
| `runbook` | 手順書 | Steps for incident response or routine operations. |
| `glossary` | 用語集 | The vault's dictionary of terms. |
| `guide` | ガイド | A walkthrough of how to use or do something. |
| `moc` | 目次 | An index note that links related documents together (Map of Content). |
| `api-spec` | API 仕様 | An API's endpoints and schemas. |
| `architectural-decision` | 設計判断 | An Architecture Decision Record (ADR). Use this rather than a custom `adr`. |

### Custom types

Any other value in lowercase kebab-case (`^[a-z0-9]+(-[a-z0-9]+)*$`) is accepted as a custom type
with no penalty — e.g. `postmortem`, `incident-report`, `design-doc`, `meeting-notes`. Before
inventing one, reuse a type already used in the vault. Checks on custom types are warnings only:

- `MALFORMED_TYPE_VALUE` — not kebab-case (`Meeting_Notes`).
- `VARIANT_TYPE_IN_VAULT` — looks like a variant (separators, singular/plural, a one-letter
  difference on words of 5+ letters) of a type that more documents in the vault use. Only the
  minority side is warned. Documents whose body has not been loaded yet are not counted.
- `TYPO_SUSPECTED_TYPE` — one or two letters away from a standard type (`runbok`).

There is no alias table: `adr` is a legitimate custom type and is not flagged, but new vaults
should use `architectural-decision`.

### Compliance levels

A document is an OKF target when the vault was created from the OKF template, or the document has
an OKF tag or a `type`. Its fields are checked in three tiers:

| Tier | Fields | Effect |
|---|---|---|
| Mandatory | `type` | Missing → **non-compliant**. |
| Recommended | `#OKF` tag (case-insensitive, `#` optional); a well-formed `type` that is neither a vault variant nor a suspected typo | Missing → **basic**. |
| Metadata | `title`, `description`, `owner` (or `author`) | Missing → **basic** (lowers the score). |

All checks pass → **full**. Front matter keys are matched case-insensitively (`Type:` works).

### Relations between documents

OKF relations are **untyped, directed links**: A → B means A's body contains a WikiLink or a
standard Markdown link to B. There are no relation kinds (`related`, `depends_on`, `parent` …) and
no front matter keys for them; write the link in the body instead. Backlinks (B ← A) are derived,
not written. The canonical link set is what `vaultStore.outgoingLinks()` returns from the parsed
blocks; broken links (target not in the vault) are not relations.

A `type: moc` document expresses grouping by linking to its members. This is unrelated to the
` ```moc ` block, whose own `type:` parameter (`query` / `backlinks` / `auto-index`) is a block
option, not an OKF type.

## Why this shape

Vellum's own YAML reader is intentionally small (`useOpenApi.ts`'s `parseYaml()` — the same parser
that reads OpenAPI specs). It handles the scalar/list shapes shown above; it does not handle YAML
anchors, flow-style collections (`{a: 1}`), or multi-document files. Front matter written by hand
or by another tool that uses those features may not read back correctly.

## Pitfalls

- A document with no front matter at all is still valid — Vellum adds a minimal `---\ntitle: ...\n---`
  block automatically the first time it's rebuilt through the rich editor (see
  [round-trip-safety.md](round-trip-safety.md)).
- Writing `draft: yes` (as opposed to `draft: true`) is read back as the literal string `"yes"`,
  not a boolean — `scripts/format-checker`'s `frontmatter-type-mismatch` rule flags this.
- `tags` written as a single unquoted string with commas (`tags: a, b, c`) is accepted, but the
  canonical form Vellum writes back is a YAML list.

## Implementation

`frontend/src/markdown/spec/frontmatter.ts` (field list) · `frontend/src/composables/useMarkdown.ts`
(`fromMarkdown()`/`toMarkdown()`) · `frontend/src/composables/useOpenApi.ts` (`parseYaml()`).
