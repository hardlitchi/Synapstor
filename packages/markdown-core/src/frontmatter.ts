/**
 * =============================================================================
 * YAML front matter の切り分けと書き戻し
 * =============================================================================
 * vellum は title / tags / owner … を Note の決まったフィールドに読み分けていた。
 * Synapstor ではメタデータは DB の列（kind / status / tags …）にあり、どのキーを使うかは
 * kind のスキーマが決める。ここでは決め打ちをやめ、汎用のオブジェクトとして読んで返す。
 * 知らないキーも消さずに持つ（消すと、人がミラーに書いたキーが保存のたびに落ちるため）。
 *
 * 往復: data が読んだときから変わっていなければ、原文（コメント・引用符・並び）をそのまま使う。
 * 変わっていれば、keyOrder の順 → 残りは元の順、で書き直す（decisions §18 のキー順固定）。
 */
import { isMap, parseDocument, stringify } from 'yaml'

export interface Frontmatter {
  /** 読んだ値。キーの並びは原文の順。 */
  data: Record<string, unknown>
  /** `---` と `---` のあいだの YAML の原文。 */
  raw: string
  /** 開きの `---` から閉じの行の改行までの原文（本文の手前まで）。 */
  source: string
}

export interface SplitResult {
  frontmatter: Frontmatter | null
  body: string
  /** 本文の 1 行目が、文書全体の何行目か（0 始まり）。 */
  bodyLine: number
}

/**
 * 文書を front matter と本文に分ける。
 * 冒頭が `---` の行で、閉じ（`---` か `...`）があり、中身が YAML のマッピングとして読めたときだけ
 * front matter とみなす。読めないとき（本文が水平線で始まっているだけ、など）は全体を本文として返す
 * （vellum も「YAML として妥当か」を確かめてから front matter 扱いしていた）。
 */
export function splitFrontmatter(markdown: string): SplitResult {
  const none: SplitResult = { frontmatter: null, body: markdown, bodyLine: 0 }
  const first = markdown.match(/^---[ \t]*(?:\n|$)/)
  if (!first) return none

  const lines = markdown.split('\n')
  let close = -1
  for (let k = 1; k < lines.length; k++) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[k]!)) {
      close = k
      break
    }
  }
  if (close === -1) return none

  const raw = lines.slice(1, close).join('\n')
  let data: Record<string, unknown>
  if (raw.trim() === '') {
    data = {}
  } else {
    const doc = parseDocument(raw, { uniqueKeys: true })
    if (doc.errors.length > 0 || !isMap(doc.contents)) return none
    data = doc.toJS() as Record<string, unknown>
  }

  const consumed = lines.slice(0, close + 1).join('\n')
  const hasNewline = markdown.length > consumed.length
  const source = hasNewline ? `${consumed}\n` : consumed
  return { frontmatter: { data, raw, source }, body: markdown.slice(source.length), bodyLine: close + 1 }
}

export interface FrontmatterFormat {
  /** 先に出すキーの順。ここに無いキーは data の順で後ろに続ける。 */
  keyOrder?: readonly string[]
}

/** 値を並べ替える（keyOrder → 残りは元の順）。undefined の値は書かない。 */
function ordered(data: Record<string, unknown>, keyOrder: readonly string[] = []): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const k of keyOrder) if (k in data && data[k] !== undefined) out[k] = data[k]
  for (const [k, v] of Object.entries(data)) if (!(k in out) && v !== undefined) out[k] = v
  return out
}

/**
 * front matter を書く（`---\n…\n---\n`）。キーが 1 つも無ければ空文字（front matter を付けない）。
 * 長い文字列を折り返さない（lineWidth: 0）のは、ミラーの差分を 1 行に収めるため。
 */
export function serializeFrontmatter(data: Record<string, unknown>, format: FrontmatterFormat = {}): string {
  const obj = ordered(data, format.keyOrder)
  if (Object.keys(obj).length === 0) return ''
  return `---\n${stringify(obj, { lineWidth: 0 })}---\n`
}

/** 2 つの値が JSON として同じか（読んだ値から変わったかを見るため）。 */
function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/**
 * front matter と本文をつなげて文書にする。
 * data が原文から変わっておらず、キー順の指定とも食い違わなければ原文を使う。
 */
export function joinFrontmatter(frontmatter: Frontmatter | null, body: string, format: FrontmatterFormat = {}): string {
  if (!frontmatter) return body
  const unchanged = sameValue(frontmatter.data, splitFrontmatter(frontmatter.source + '\n').frontmatter?.data)
  const orderOk =
    !format.keyOrder ||
    sameValue(Object.keys(frontmatter.data), Object.keys(ordered(frontmatter.data, format.keyOrder)))
  if (unchanged && orderOk) return frontmatter.source + body
  return serializeFrontmatter(frontmatter.data, format) + body
}
