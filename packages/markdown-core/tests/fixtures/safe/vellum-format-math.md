# Math (TeX)

Vellum renders TeX math with [KaTeX](https://katex.org/). The syntax is GitHub's, so a document
that shows formulas here shows the same formulas when the vault is browsed on GitHub or GitLab.

## Block math

Either of these produces a centered formula on its own line:

````markdown
$$
\int_0^1 x^2 \, dx = \frac{1}{3}
$$
````

````markdown
```math
E = mc^2
```
````

A one-line form (`$$ a^2 + b^2 = c^2 $$`) is also read as a block. Note that Vellum's writer
expands it to the three-line form when a document is rebuilt — see [Pitfalls](#pitfalls).

Both notations render identically; Vellum remembers which one you wrote and writes the same one
back, so switching between them is never done behind your back.

## Inline math

```markdown
円の面積は $\pi r^2$ です。
```

There is a second form for expressions that contain a `$` of their own:

```markdown
価格は $`\$100`$ です。
```

`$…$` is only treated as math when all three of these hold — the same rule Pandoc uses, so that
ordinary prose about money does not turn into formulas:

1. the character right after the opening `$` is not a space (and not another `$`),
2. the character right before the closing `$` is not a space,
3. the character right after the closing `$` is not a digit.

So `コストは $100 と $200 です。` stays text, while `$x + y$` is math. A `$` written as `\$` never
opens math.

## What is supported inside the formula

Whatever KaTeX supports — see the [KaTeX function list](https://katex.org/docs/supported.html).
This is a subset of full LaTeX: no `\usepackage`, no TikZ, no user-defined environments beyond
what KaTeX ships.

KaTeX is rendered with `trust: false`, so commands that would emit arbitrary HTML or links
(`\href`, `\htmlData`, `\includegraphics`) are inert. Vault content comes from a remote repository
and is readable through share links, so the renderer is not given that power.

If a formula contains something KaTeX cannot read, only the unreadable part is shown in red — the
rest of the document renders normally, and nothing is lost from the source.

## While editing

In rich edit mode a block formula is shown as its TeX source in a text area (the same treatment
`mermaid` gets): you cannot type on top of a typeset formula. It is typeset again as soon as you
return to read mode. Inline math appears as a small monospace chip carrying the TeX; edit it in
the source pane.

## Pitfalls

- A one-line `$$ x = 1 $$` is rewritten as three lines (`$$` / `x = 1` / `$$`) when the document is
  rebuilt from the editor. The formula is unchanged; only the source layout is.
- `$$` inside a code fence is code, not math — the fence is read first.
- A `$$` block with no closing `$$` swallows the rest of the file as one formula.
  `scripts/format-checker` reports this as `math-unclosed-block`.
- The checker does not validate TeX itself. A formula that is syntactically wrong is only visible
  once KaTeX tries to typeset it in the browser (in red, in place).
- A math block inside a section pulled in with `<!-- include: ... -->` is not carried into the
  embed (the same is true of tables) — see [include.md](include.md).
- KaTeX brings its own fonts (Computer Modern). That is deliberate and is not a fourth typographic
  register in the sense of `design.md`: math has to be set in a math face for the spacing and the
  symbols to be right.

## Implementation

`frontend/src/markdown/spec/math.ts` (the patterns) ·
`frontend/src/composables/useMarkdown.ts` (`fromMarkdown()`, `toMarkdown()`, `parseInline()`) ·
`frontend/src/composables/useKatex.ts` · `frontend/src/components/editor/MathFigure.vue` ·
`scripts/format-checker/src/rules/math.ts`.
