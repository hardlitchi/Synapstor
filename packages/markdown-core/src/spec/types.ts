/**
 * =============================================================================
 * Markdown 拡張構文の仕様データの型
 * =============================================================================
 * vellum frontend/src/markdown/spec/ からのコピー。Vue・DOM・fetch のいずれにも依存しないので
 * そのまま持ってこられた。相対 import には拡張子（`.js`）を付ける（NodeNext の解決のため）。
 *
 * ここに置くのは構文そのものの「メタデータ」（正規表現・フィールド一覧・例）
 * だけで、パース処理の本体は markdown-core の block.ts / inline.ts にある。データと消費側を
 * 分けておくことで、解析と記法の説明（describe_schema・手引き）が同じ定義を参照できる。
 */

/** 構文の分類。docs/format/ のファイル分割ともおおむね対応します。 */
export type SyntaxCategory = 'frontmatter' | 'inline' | 'block' | 'embed' | 'plugin'

/** 記法の実例。docs 生成・SKILL.md 執筆にそのまま転記できるよう Markdown の実文字列で持ちます。 */
export interface SyntaxExample {
  markdown: string
  /** 何が起きるかの一言（WHY寄り）。 */
  note?: string
}

/** front matter の 1 フィールド分の期待値。 */
export interface FrontmatterFieldSpec {
  key: string
  type: 'string' | 'string[]' | 'boolean' | 'unknown'
  /** 既知キーの別名（例: owner のエイリアス author）。 */
  aliases?: string[]
}

/** 1 つの拡張構文の仕様。 */
export interface SyntaxSpec {
  /** 一意な ID。docs 生成・CLI の --rule・エラーメッセージで共通して使う（kebab-case）。 */
  id: string
  /** 短い名前（例: 'WikiLink'）。 */
  title: string
  /** 説明。なぜこの記法かを含める。 */
  description: string
  category: SyntaxCategory
  examples: SyntaxExample[]
  /** 実装（useMarkdown.ts 等）中で対応する箇所への手がかり。行番号は変わりうるので関数名までに留める。 */
  implementationRef?: string
  /** 往復（isRoundTripSafe）で失われうる理由。無ければ安全。 */
  roundTripCaveat?: string
}
