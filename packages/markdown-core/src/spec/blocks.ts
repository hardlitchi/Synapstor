import type { SyntaxSpec } from './types.js'

/**
 * 用語行（`- **term** — description`）を認識する正規表現。
 * ダッシュは em dash（—）・en dash（–）・ハイフン（-）のいずれも許容します。
 * markdown-core では用語行を独立した段（vellum の Block.type 'i'）にせず、ふつうの箇条書きとして
 * 読みます（書き戻しで `-` や `—` の種類が変わらないようにするため）。用語行かどうかは
 * この正規表現で項目の原文を見て判定してください。
 */
export const TERM_LINE_PATTERN = /^[-*]\s+\*\*(.+?)\*\*\s*[—–-]\s*(.*)$/

/** 用語行を書き出すときのテンプレート。 */
export function formatTermLine(term: string, text: string): string {
  return `- **${term}** — ${text}`
}

export const TERM_LINE_SPEC: SyntaxSpec = {
  id: 'term-line',
  title: 'Term line',
  description:
    '箇条書きの先頭を太字にし、em dash（—）で説明を続けると、Vellum は用語集の 1 行として認識します。太字の位置とダッシュの種類がずれると、ただの箇条書きとして扱われます。',
  category: 'block',
  examples: [
    { markdown: '- **保管庫** — ひとつの GitHub リポジトリ。中の Markdown 全体をひとまとまりの資料として扱います。' },
  ],
  implementationRef: 'markdown-core では箇条書き（Block.type === "l"）として読む。判定は TERM_LINE_PATTERN',
}
