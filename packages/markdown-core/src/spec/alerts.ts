import type { SyntaxSpec } from './types.js'

/** GitHub Blockquote Alert として認識される種別一覧。表示ラベルは英語（GitHub の記法に合わせています）。 */
export const ALERT_TYPES: { id: string; label: string }[] = [
  { id: 'note', label: 'Note' },
  { id: 'tip', label: 'Tip' },
  { id: 'important', label: 'Important' },
  { id: 'warning', label: 'Warning' },
  { id: 'caution', label: 'Caution' },
]

/**
 * `> [!NOTE]` 等の 1 行目にマッチする正規表現。
 * markdown-core の block.ts（parseQuote）がこの ID 一覧を使って `[!XXX]` を判定し、
 * html.ts が同じ ID で表示の題名を切り替えます。GitHub と同じく `[!XXX]` が 1 行目に単独で
 * 書かれているときだけ Alert として読みます（vellum は後ろに本文が続く形も Alert にしていた）。
 */
export function alertPattern(): RegExp {
  const ids = ALERT_TYPES.map((a) => a.id.toUpperCase()).join('|')
  return new RegExp(`^\\[!(${ids})\\](?:\\s*(.*))?$`, 'i')
}

export const ALERT_SPEC: SyntaxSpec = {
  id: 'github-alert',
  title: 'GitHub-style blockquote alert',
  description:
    '引用（`>`）の 1 行目に `[!NOTE]` `[!TIP]` `[!IMPORTANT]` `[!WARNING]` `[!CAUTION]` のいずれかを書くと、種別付きの注意書きとして表示されます。それ以外の文字列はただの引用として扱われます。',
  category: 'block',
  examples: [{ markdown: '> [!NOTE]\n> ここに注意書きの本文を書きます。' }],
  implementationRef: 'markdown-core block.ts の parseQuote()、html.ts の Renderer.block()',
}
