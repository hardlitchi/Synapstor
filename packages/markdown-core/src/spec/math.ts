import type { SyntaxSpec } from './types.js'

/**
 * 数式（TeX）記法の定義。書き方は GitHub / GitLab に合わせています。
 * 保管庫の中身は GitHub でもそのまま読まれるので、Vellum だけで通じる書き方を
 * 増やさず、向こうで数式になるものがこちらでも数式になる、を基準にしています。
 */

/**
 * 独立した行の `$$` で始まる数式ブロックの開始行。
 * `$$` だけの行（次の `$$` の行までが本文）と、`$$ x = 1 $$` と 1 行で書いた形の
 * 両方を拾います。1 行で書いた場合は 1 つ目のキャプチャに中身が入ります。
 */
export const MATH_BLOCK_OPEN_PATTERN = /^\$\$[ \t]*(?:(.+?)[ \t]*\$\$)?$/

/** 数式ブロックの終わりの行（`$$` だけの行）。 */
export const MATH_BLOCK_CLOSE_PATTERN = /^\$\$$/

/**
 * インライン数式 `$…$`。
 *
 * 判定は Pandoc と同じ 3 条件にしています。「$100 と $200」のような金額が
 * 数式に化けるのを防ぐためで、これが無いと普通の文章が壊れます。
 *   1. 開きの `$` の直後が空白・`$` でない
 *   2. 閉じの `$` の直前が空白でない
 *   3. 閉じの `$` の直後が数字でない
 * 加えて、`\$` と書いた（＝エスケープした）ドルでは始まりません。
 */
export const INLINE_MATH_PATTERN = /(?<!\\)\$(?![\s$])((?:\\.|[^\\$\n])+?)(?<!\s)\$(?!\d)/g

/**
 * インライン数式のもう 1 つの書き方 `` $`…`$ ``（GitHub の記法）。
 * 式の中に `$` が出てくるときは、上の `$…$` では閉じ位置が狂うので、
 * こちらで囲みます。
 */
export const INLINE_MATH_TICK_PATTERN = /\$`([^`\n]+)`\$/g

export const MATH_SPEC: SyntaxSpec = {
  id: 'math',
  title: 'Math (TeX)',
  description:
    'TeX の数式を表示します。`$$` で囲んだ行（または ```math のコードフェンス）は独立した数式ブロックに、`$…$` と `` $`…`$ `` は文中の数式になります。描画は KaTeX で、対応している命令も KaTeX の範囲です。',
  category: 'block',
  examples: [
    { markdown: '$$\n\\int_0^1 x^2 \\, dx = \\frac{1}{3}\n$$', note: '独立した数式ブロック' },
    { markdown: '```math\nE = mc^2\n```', note: 'コードフェンスで書いた数式ブロック（GitHub と同じ扱い）' },
    { markdown: '円の面積は $\\pi r^2$ です。', note: '文中の数式' },
    { markdown: '価格は $`\\$100`$ です。', note: '式の中に $ を含めたいときの書き方' },
  ],
  implementationRef: 'markdown-core block.ts / serialize.ts / inline.ts。描画（KaTeX）は使う側',
}
