import type { SyntaxSpec } from './types.js'
import { FRONTMATTER_SPEC } from './frontmatter.js'
import { TERM_LINE_SPEC } from './blocks.js'
import { ALERT_SPEC } from './alerts.js'
import { INCLUDE_SPEC } from './include.js'
import { STYLE_SPEC } from './style.js'
import { WIKILINK_SPEC } from './inline-marks.js'
import { MATH_SPEC } from './math.js'
import { GFM_SPECS } from './gfm.js'

export * from './types.js'
export * from './frontmatter.js'
export * from './blocks.js'
export * from './alerts.js'
export * from './include.js'
export * from './style.js'
export * from './inline-marks.js'
export * from './math.js'
export * from './gfm.js'

/**
 * 仕様データ化した Markdown 構文の一覧。vellum 由来の 6 構文（front matter・用語行・GitHub Alert・
 * include・WikiLink・数式）に、markdown-core で読めるようにした GFM の構文（gfm.ts）を足している。
 * 説明文（description・例・roundTripCaveat）は vellum から持ってきたもので、Synapstor の実装と合わない箇所がある
 * （WikiLink の basename 一致・include の展開・OpenAPI の委譲・front matter の自動付加は Synapstor では行わない）。
 * SYNTAX_SPECS は今どこからも使われておらず、describe_schema の notations は core の plugins.listNotations() から作る。
 * 書き方の正は docs/guide/notation.md（例はテストで検査している）なので、ここの説明は信じずにそちらを見る。
 */
export const SYNTAX_SPECS: SyntaxSpec[] = [
  FRONTMATTER_SPEC,
  TERM_LINE_SPEC,
  ALERT_SPEC,
  INCLUDE_SPEC,
  STYLE_SPEC,
  WIKILINK_SPEC,
  MATH_SPEC,
  ...GFM_SPECS,
]
