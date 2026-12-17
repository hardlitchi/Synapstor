import type { SyntaxSpec } from './types.js'

/**
 * `<!-- include: path#見出し -->`（日本語版 `<!-- 埋め込み: … -->` も可）にマッチする正規表現。
 * markdown-core の block.ts（Block.type 'inc'）がこの 1 箇所を参照します。
 * 埋め込みの解決（中身の取り込み）は使う側の仕事です。
 */
// `#` あり・なしで末尾の空白と `[^>]*` が重ならないように分け、--> の無い行での多項式バックトラックを防ぐ
export const INCLUDE_PATTERN = /^<!--\s*(?:include|埋め込み)\s*:\s*([^#\s>]+)(?:#([^>]*)|[ \t]*)-->$/

export const INCLUDE_SPEC: SyntaxSpec = {
  id: 'include',
  title: 'Section embedding (include)',
  description:
    '`<!-- include: path -->` でファイル全体を、`<!-- include: path#見出し -->` で指定した見出し配下（次の見出しまで）だけを埋め込みます。',
  category: 'embed',
  examples: [
    { markdown: '<!-- include: guides/yougo.md#用語一覧 -->', note: '見出し単位の埋め込み' },
    { markdown: '<!-- include: specs/api/openapi.yml -->', note: 'ファイル全体の埋め込み（OpenAPI YAML はそのまま ApiSpecView に委譲されます）' },
  ],
  implementationRef: 'markdown-core block.ts の parseBlockLines()、serialize.ts',
}
