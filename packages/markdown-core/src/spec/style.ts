import type { SyntaxSpec } from './types.js'

// 「この表だけ」「この段落だけ」の見た目の印（decisions §43）。値は本文に書かせず、名前だけを書く。
// 名前の形は shared の DESIGN_NAME_PATTERN と同じ（markdown-core は shared に依らないので写して持ち、core のテストで一致を見る）。

/** 型の名前。class 名とデザインの blockStyles のキーに使うので、狭い文字だけに絞る。 */
export const STYLE_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/

/**
 * 印の行（前後の空白を除いた行全体）。行全体の厳密一致だけを記法とみなす。
 * `<!-- style: a --> 文` のような行は CommonMark では HTML ブロックが行ごと素通しになるので、印にしない（12 §3）。
 */
export const STYLE_MARK_PATTERN = /^<!--\s*style:\s*([a-z0-9][a-z0-9-]{0,39})\s*-->$/

/** 書き損じの候補（警告だけに使う）。`style` で始まるコメントだけを見る（`<!-- table of contents -->` を巻き込まない）。 */
export const STYLE_MARK_LOOSE_PATTERN = /^<!--\s*style\b/i

/** 印の付いた要素の class。markdown-core が出し、Web の useSanitize と当てる関数が同じ形で検査し直す。 */
export const STYLE_CLASS_PREFIX = 'md-style-'
export const STYLED_CLASS = 'md-styled'

export const STYLE_SPEC: SyntaxSpec = {
  id: 'style',
  title: 'Block style mark',
  description:
    '表か段落の真上の行（空行なし）に `<!-- style: 名前 -->` を書くと、その表・段落にデザインの型（blockStyles）の見た目が当たります。GitHub・ミラーでは見えません。',
  category: 'block',
  examples: [{ markdown: '<!-- style: report -->\n| 項目 | 値 |\n| --- | --- |\n| a | 1 |', note: '表に型 report を当てる' }],
  implementationRef: 'markdown-core block.ts の parseBlockLines()、html.ts、serialize.ts',
}
