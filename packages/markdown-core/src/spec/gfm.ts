import type { SyntaxSpec } from './types.js'

/**
 * markdown-core で読めるようにした GFM の構文（vellum では読めなかったもの）。
 * エージェントは一般的な GFM を書くので、ここに挙げたものはすべて往復で原文どおりに戻る。
 */

export const FOOTNOTE_SPEC: SyntaxSpec = {
  id: 'footnote',
  title: 'Footnote',
  description: '`[^1]` で参照し、`[^1]: 本文` で定義します。定義の続きの行は 4 文字字下げします。定義の無い `[^x]` はただの文字です。',
  category: 'inline',
  examples: [{ markdown: '本文[^1]。\n\n[^1]: 脚注の本文。' }],
  implementationRef: 'markdown-core inline.ts（FootnoteRefPart）、block.ts（Block.type "fn"）',
}

export const AUTOLINK_SPEC: SyntaxSpec = {
  id: 'autolink',
  title: 'Autolink',
  description: '`<https://…>` と、文中の裸の `https://…` `www.…` をリンクにします（GFM）。末尾の句読点と対応しない閉じ括弧は URL に含めません。`synapstor://node/<id>` もノード参照として拾います。',
  category: 'inline',
  examples: [{ markdown: '<https://example.com> と https://example.com/path を参照。' }],
  implementationRef: 'markdown-core inline.ts（LinkPart.kind "autolink" / "bare"）',
}

export const REFERENCE_LINK_SPEC: SyntaxSpec = {
  id: 'reference-link',
  title: 'Reference link',
  description: '`[text][ref]` `[ref][]` `[ref]` と、`[ref]: url "title"` の定義。参照名は大文字小文字と空白の違いを区別しません。定義の無い参照はただの文字です。',
  category: 'inline',
  examples: [{ markdown: '[設計決定][decisions]\n\n[decisions]: ../decisions.md "設計決定"' }],
  implementationRef: 'markdown-core inline.ts（LinkPart.kind "full" / "collapsed" / "shortcut"）、block.ts（Block.type "def"）',
}

export const TABLE_SPEC: SyntaxSpec = {
  id: 'table',
  title: 'Table',
  description: '見出し行・区切り行・本文の行。列の数に制限はなく、区切り行の `:---` `:---:` `---:` は桁揃えとして保持されます。セルの中の `|` は `\\|` と書きます。',
  category: 'block',
  examples: [{ markdown: '| 用語 | 意味 | 備考 |\n|:--|:-:|--:|\n| 版 | スナップショット | 追記のみ |' }],
  implementationRef: 'markdown-core block.ts（Block.type "tbl"、rows / align / rawRows）',
}

export const HEADING_ANCHOR_SPEC: SyntaxSpec = {
  id: 'heading-anchor',
  title: 'Heading anchor',
  description: '見出しのアンカーは GitHub と同じ規則で作ります（小文字にし、記号を消し、空白をハイフンに。日本語は残る）。同じ見出しが 2 回目以降に出ると `-1` `-2` が付きます。節の指定（fetch_node の sections、replace_section）に使えます。',
  category: 'block',
  examples: [{ markdown: '## 用語（定義）', note: 'アンカーは `用語定義`' }],
  implementationRef: 'markdown-core slug.ts（Slugger）、analyze.ts（outline / section）',
}

export const GFM_SPECS: SyntaxSpec[] = [FOOTNOTE_SPEC, AUTOLINK_SPEC, REFERENCE_LINK_SPEC, TABLE_SPEC, HEADING_ANCHOR_SPEC]
