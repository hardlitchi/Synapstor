# OpenAPI embed

## Syntax

Two ways to embed an OpenAPI 3.1 spec:

1. A fenced code block tagged `yaml`, `openapi`, or `swagger`:

   ````markdown
   ```yaml
   openapi: 3.1.0
   info:
     title: Example API
     version: "1.0"
   paths:
     /widgets:
       get:
         summary: List widgets
         responses:
           "200":
             description: OK
   ```
   ````

2. A standalone `.yml`/`.yaml` file, included via [include.md](include.md):

   ```markdown
   <!-- include: specs/api/openapi.yml -->
   ```

Either way, if the YAML parses as an OpenAPI document with at least one path operation, it renders
as an endpoint list (`ApiSpecView.vue`) — method, path, parameters, request/response bodies —
instead of raw YAML text. OpenAPI **3.0** and **3.1** are treated the same way: the renderer never
branches on the `openapi:` version, it just reads `paths` and shows whatever version string it finds.
An unquoted `openapi: 3.0` keeps its trailing zero (shown as `OpenAPI 3.0`, not `OpenAPI 3`): the
minimal parser leaves a number-like scalar as a string whenever coercing it to a number would change
how it reads back (`3.0`, `007`), and only real numbers (`3.5`) become numbers.

## Request and response bodies (schemas)

Request bodies (`requestBody.content.<media>.schema`) and response bodies
(`responses.<code>.content.<media>.schema`) are expanded into an indented field list — property
name, type, whether it is `required`, and its `description`. When several media types are present,
`application/json` wins, otherwise the first one is used.

`$ref` pointers into the **same document** (`#/components/schemas/...`) are resolved and inlined, so a
response whose schema is just `$ref: '#/components/schemas/Token'` shows `Token`'s own fields.
Arrays collapse to a `Type[]` label (`string[]`, `Token[]`); an array of inline objects expands its
element's properties one level in. Recursive schemas (a type that refers back to itself) stop at the
repeat instead of looping, and expansion is capped at six levels deep.

A `$ref` to *another file* is still just an opaque string to the minimal YAML parser (see below), so
its target cannot be inlined — the field shows the reference, not its contents.

## The YAML parser is intentionally small

`useOpenApi.ts`'s `parseYaml()` is Vellum's own minimal YAML reader (the same one used for front
matter, see [frontmatter.md](frontmatter.md)). It does **not** support:

- YAML anchors and aliases (`&anchor`, `*alias`)
- Flow-style collections (`{a: 1}`, `[1, 2, 3]`)
- Multi-document files (`---` separators mid-file)

A spec written with `$ref` pointers to *other files* is fine (those are just strings to this
parser); a spec relying on in-file YAML anchors to avoid repetition will not resolve those
references.

## Fallback behavior

If the YAML parses but produces **zero path operations** (no `paths` key, or a `paths` key with no
`get`/`post`/`put`/`patch`/`delete` operations under it), Vellum does not render an endpoint list —
it falls back to showing the block as plain code. This is a silent fallback, not an error: a
half-written spec, or one using `$ref`-only paths with no inline operations, will just look like a
code block with no explanation of why the API view didn't appear.

## Implementation

`frontend/src/composables/useOpenApi.ts` (`parseYaml()`, `toApiView()`, `apiViewOfBlock()`) ·
`frontend/src/components/editor/ApiSpecView.vue`.
