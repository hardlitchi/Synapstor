import type { SyntaxSpec } from './types.js'

/**
 * WikiLink（`[[path]]` / `[[path|label]]`）を検出する正規表現の断片。
 * markdown-core の inline.ts は 1 文字ずつ進む走査に置き換えたので、この正規表現は使っていません
 * （vellum では巨大な正規表現の一部でした）。リンクを集めるなら extractLinks() を使ってください。
 * ここに残しているのは、本文をざっと grep する道具として使えるようにするためです。
 */
export const WIKILINK_PATTERN = /\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g

/** 標準 Markdown リンク（`[label](path)`）を検出する正規表現の断片。画像記法 `![...]〈...〉` にもマッチします。 */
export const MARKDOWN_LINK_PATTERN = /!?\[([^\]]*)\]\(([^)]*)\)/g

export const WIKILINK_SPEC: SyntaxSpec = {
  id: 'wikilink',
  title: 'WikiLink',
  description: '`[[path]]` または `[[path|label]]`。保管庫内の既知パスに対して、そのまま／.md付加／相対解決／basename一致の順で解決されます。',
  category: 'inline',
  examples: [{ markdown: '[[guides/yougo.md|用語集]]' }, { markdown: '[[#見出し]]', note: '同一文書内のアンカー' }],
  implementationRef: 'markdown-core inline.ts の parseInline()、path.ts の resolveWikiPath()',
}
