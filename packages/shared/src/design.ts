// デザイン（名前付きの見た目の設定、decisions §42）の契約: スキーマ・本文からの取り出し・コントラスト・CSS 変数への写像。
// core（書き込みの検査と一覧）と web（表示・編集・書き出し）が同じ関数で検査するため、DOM にも DB にも依らない形でここに置く。
import { z } from 'zod'
import type { NodeStatus } from './node.js'

/** デザインの名前。`/ops/design/<name>` の末尾とタグ `design:<name>` の値。パスの連結に使わないよう、狭い文字だけに絞る。 */
export const DESIGN_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/
/** インスタンス全体の既定（予約名）。「既定にする」はこのノードへ値を写す操作で、ポインタを別に持たない。 */
export const DEFAULT_DESIGN_NAME = 'default'
export const DESIGN_PATH_PREFIX = '/ops/design/'
/** 本文の中の JSON を囲むフェンスの言語名。`design` だと既存の設計メモと衝突するので、製品名を前に付ける。 */
export const DESIGN_FENCE = 'synapstor-design'
export const DESIGN_TAG_NS = 'design'
/** 項目は固定なので 1KB で収まる。余白を見て 8KB。 */
export const DESIGN_JSON_MAX_BYTES = 8192
/** `/ops/design/` 直下の生きたノードの上限。一覧を毎回全部解析しても軽いうちに留める。 */
export const DESIGN_MAX_COUNT = 50

/**
 * 色は `#rrggbb` だけ。名前色・rgb()・var() を許すと、style 属性に入れたときに `url(` や `;` を
 * 混ぜる余地が生まれるため、文字の集合そのものを狭める。
 */
const HEX_PATTERN = /^#[0-9a-fA-F]{6}$/
const Hex = z.string().regex(HEX_PATTERN, 'must be a #rrggbb color')

export const DESIGN_BODY_FONTS = ['default', 'mincho', 'gothic'] as const
export const DESIGN_HEADING_FONTS = ['body', 'mincho', 'gothic'] as const
export const DESIGN_TABLE_PADDINGS = ['compact', 'normal', 'roomy'] as const
export const DESIGN_SIZE_RANGE = { min: 13, max: 22 } as const
export const DESIGN_LEADING_RANGE = { min: 1.3, max: 2.4 } as const

// --- 表と段落の型（decisions §43） -------------------------------------------------

/** 1 つのデザインに置ける型の数。編集画面の一覧が 1 画面に収まり、8KB にも十分収まる数。 */
export const DESIGN_BLOCK_STYLES_MAX = 12
export const DESIGN_BLOCK_STYLE_KINDS = ['table', 'paragraph'] as const
export type BlockStyleKind = (typeof DESIGN_BLOCK_STYLE_KINDS)[number]
/** 表示名の上限。編集プレビューの選択肢に 1 行で出せる長さ。 */
export const DESIGN_BLOCK_STYLE_LABEL_MAX = 40

const BlockStyleLabel = z.string().trim().min(1, 'label must not be empty').max(DESIGN_BLOCK_STYLE_LABEL_MAX)

/**
 * 表の型。既存の table 群と同じ項目に、表全体の地（bg）と文字（color）を足したもの。
 * 地と文字は対で持たせる（片方だけだと、重ねた先の色と組んで読めなくなりうる。検査を型の中で閉じるため）。
 */
const tableBlockStyleSchema = z.strictObject({
  label: BlockStyleLabel,
  kind: z.literal('table'),
  headBg: Hex.optional(),
  headColor: Hex.optional(),
  stripe: z.union([Hex, z.literal('none')]).optional(),
  rule: Hex.optional(),
  padding: z.enum(DESIGN_TABLE_PADDINGS).optional(),
  bg: Hex.optional(),
  color: Hex.optional(),
})

/** 段落の型は地と文字だけ。罫を付けない（金・朱の左罫でアラートや画面の部品に見せかけられるため。team/12 §2）。 */
const paragraphBlockStyleSchema = z.strictObject({
  label: BlockStyleLabel,
  kind: z.literal('paragraph'),
  bg: Hex,
  color: Hex,
})

export const blockStyleSchema = z.discriminatedUnion('kind', [tableBlockStyleSchema, paragraphBlockStyleSchema])
export type BlockStyle = z.infer<typeof blockStyleSchema>
export type TableBlockStyle = z.infer<typeof tableBlockStyleSchema>
export type ParagraphBlockStyle = z.infer<typeof paragraphBlockStyleSchema>

/**
 * 型の表。表と段落で 1 つの名前空間（種類違いは本文の warning で拾う）。キーは本文の印の名前と同じ形。
 * max は保存するデザインでは 12。default とノードのデザインを重ねた結果は 24 まで（重ねた後にもう一度検査するため）。
 */
function blockStylesSchema(max: number) {
  return z
    .record(z.string().regex(DESIGN_NAME_PATTERN, 'style name must match ^[a-z0-9][a-z0-9-]{0,39}$'), blockStyleSchema)
    .superRefine((styles, ctx) => {
      const names = Object.keys(styles)
      if (names.length > max) ctx.addIssue({ code: 'custom', message: `at most ${max} block styles` })
      for (const name of names) {
        const style = styles[name]!
        if (style.kind !== 'table') continue
        if ((style.bg === undefined) !== (style.color === undefined)) ctx.addIssue({ code: 'custom', path: [name], message: 'bg and color must be set together' })
        if ((style.headBg === undefined) !== (style.headColor === undefined)) {
          ctx.addIssue({ code: 'custom', path: [name], message: 'headBg and headColor must be set together' })
        }
      }
    })
}

function makeDesignSchema(maxBlockStyles: number) {
  return z.strictObject({
    version: z.literal(1),
    body: z
      .strictObject({
        font: z.enum(DESIGN_BODY_FONTS).optional(),
        size: z.number().int().min(DESIGN_SIZE_RANGE.min).max(DESIGN_SIZE_RANGE.max).optional(),
        leading: z.number().min(DESIGN_LEADING_RANGE.min).max(DESIGN_LEADING_RANGE.max).optional(),
        color: Hex.optional(),
        paper: Hex.optional(),
      })
      .optional(),
    heading: z
      .strictObject({
        font: z.enum(DESIGN_HEADING_FONTS).optional(),
        color: Hex.optional(),
      })
      .optional(),
    table: z
      .strictObject({
        headBg: Hex.optional(),
        headColor: Hex.optional(),
        stripe: z.union([Hex, z.literal('none')]).optional(),
        rule: Hex.optional(),
        padding: z.enum(DESIGN_TABLE_PADDINGS).optional(),
      })
      .optional(),
    link: z.strictObject({ color: Hex.optional() }).optional(),
    blockStyles: blockStylesSchema(maxBlockStyles).optional(),
  })
}

/**
 * 検証の正。strict なので未知の項目は拒否する（取り込んだファイルの綴り違いを黙って捨てると、
 * 効いたつもりの設定が効かない）。生 CSS の入る項目は作らない。
 */
export const designSchema = makeDesignSchema(DESIGN_BLOCK_STYLES_MAX)
/** 重ねた結果（mergeDesigns）を描く直前に検査し直すための形。型の数だけが 2 つ分まで広い。 */
const mergedDesignSchema = makeDesignSchema(DESIGN_BLOCK_STYLES_MAX * 2)
export type Design = z.infer<typeof designSchema>

export type DesignParseResult = { ok: true; design: Design } | { ok: false; errors: string[] }

export function parseDesign(json: unknown): DesignParseResult {
  const result = designSchema.safeParse(json)
  if (result.success) return { ok: true, design: result.data }
  return { ok: false, errors: result.error.issues.map((issue) => `${issue.path.length > 0 ? issue.path.join('.') : '(root)'}: ${issue.message}`) }
}

/**
 * 本文から synapstor-design のフェンスを 1 つだけ取り出す。0 個・2 個以上は誤り（どれが効くかを
 * 読み手に推測させないため）。
 */
export function extractDesignJson(body: string): { ok: true; json: string } | { ok: false; error: string } {
  return extractSingleFence(body, DESIGN_FENCE)
}

/**
 * 本文から言語名が lang のフェンスを 1 つだけ取り出す（デザインと整理の点検の設定 `/ops/health` が使う）。
 * 他のフェンス（```` ```markdown ```` の中の例など）の中は数えないよう、CommonMark のフェンスの開閉を全部追う。
 */
export function extractSingleFence(body: string, lang: string): { ok: true; json: string } | { ok: false; error: string } {
  const lines = body.split(/\r?\n/)
  const found: string[] = []
  let open: { char: string; length: number; match: boolean; start: number } | null = null
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (open === null) {
      const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
      if (!m) continue
      const fence = m[1]!
      const info = m[2]!.trim()
      // バッククォートのフェンスの info に ` は入れられない（CommonMark）。入っていればフェンスではない
      if (fence[0] === '`' && info.includes('`')) continue
      open = { char: fence[0]!, length: fence.length, match: info.split(/\s+/)[0] === lang, start: i }
      continue
    }
    const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line)
    if (close && close[1]![0] === open.char && close[1]!.length >= open.length) {
      if (open.match) found.push(lines.slice(open.start + 1, i).join('\n'))
      open = null
    }
  }
  if (open?.match) return { ok: false, error: `the ${lang} block is not closed` }
  if (found.length === 0) return { ok: false, error: `no \`\`\`${lang} block in the body` }
  if (found.length > 1) return { ok: false, error: `${found.length} \`\`\`${lang} blocks in the body; keep exactly one` }
  return { ok: true, json: found[0]! }
}

/** `/ops/design/<name>` 直下だけを名前に読む。孫以下・規則に合わない末尾は null（祖先の解決を作らない）。 */
export function designNameFromPath(path: string): string | null {
  if (!path.startsWith(DESIGN_PATH_PREFIX)) return null
  const name = path.slice(DESIGN_PATH_PREFIX.length)
  return DESIGN_NAME_PATTERN.test(name) ? name : null
}

/**
 * ノードのタグから使うデザインの名前を読む。`design:` の最初の 1 つだけを見て、名前規則に合わなければ null。
 * TAG_PATTERN は `.` `/` や全角の小文字も通すので、ここで狭め直してから一覧の Map を引く（パスに連結しない）。
 */
export function designNameFromTags(tags: readonly string[]): string | null {
  const prefix = `${DESIGN_TAG_NS}:`
  const tag = tags.find((t) => t.startsWith(prefix))
  if (tag === undefined) return null
  const name = tag.slice(prefix.length)
  return DESIGN_NAME_PATTERN.test(name) ? name : null
}

/**
 * 項目ごとの上書き（tokens.css → default → ノードのデザイン の順に重ねる）。
 * 型（blockStyles）だけは名前ごとに丸ごと上書きする（項目ごとに混ぜると、保存時に検査した地と文字の組が崩れるため）。
 */
export function mergeDesigns(base: Design, over: Design): Design {
  const out: Design = { version: 1 }
  for (const group of ['body', 'heading', 'table', 'link'] as const) {
    const merged = { ...(base[group] ?? {}), ...stripUndefined(over[group] ?? {}) }
    if (Object.keys(merged).length > 0) (out as Record<string, unknown>)[group] = merged
  }
  const styles = { ...(base.blockStyles ?? {}), ...(over.blockStyles ?? {}) }
  if (Object.keys(styles).length > 0) out.blockStyles = styles
  return out
}

function stripUndefined<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>
}

/**
 * 未指定の色を補う既定（web の tokens.css の oklch を sRGB に丸めたもの）。コントラストの計算だけに使い、
 * CSS には出さない（画面の既定は tokens.css が正のまま）。
 */
export const DESIGN_BASE_COLORS = {
  ink: '#241e1a',
  paper: '#fcfaf7',
  rule: '#d3d0cd',
} as const

/** WCAG 2.x の相対輝度によるコントラスト比（1〜21）。 */
export function contrastRatio(a: string, b: string): number {
  const la = luminance(a)
  const lb = luminance(b)
  const [hi, lo] = la >= lb ? [la, lb] : [lb, la]
  return (hi + 0.05) / (lo + 0.05)
}

function luminance(hex: string): number {
  if (!HEX_PATTERN.test(hex)) throw new Error(`not a #rrggbb color: ${hex}`)
  const channel = (offset: number) => {
    const c = parseInt(hex.slice(offset, offset + 2), 16) / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5)
}

/** 実際に描かれる色（未指定は本文の色・紙の色に従う）。designToCssVars とコントラストの検査が同じ連鎖を使う。 */
export function effectiveDesignColors(design: Design): { text: string; paper: string; heading: string; link: string; headText: string; headBg: string; stripe: string | null } {
  const text = design.body?.color ?? DESIGN_BASE_COLORS.ink
  const paper = design.body?.paper ?? DESIGN_BASE_COLORS.paper
  const stripe = design.table?.stripe
  return {
    text,
    paper,
    heading: design.heading?.color ?? text,
    link: design.link?.color ?? text,
    headText: design.table?.headColor ?? text,
    headBg: design.table?.headBg ?? paper,
    stripe: stripe === undefined || stripe === 'none' ? null : stripe,
  }
}

export const DESIGN_CONTRAST_MIN = 3
export const DESIGN_CONTRAST_WARN = 4.5

/**
 * 3:1 未満は error（保存を断る。文字を地に溶かして隠す・偽装する柵）、4.5:1 未満は warning。
 * 縞の行の地も本文の文字と組むので対に入れる。
 */
export function checkDesignContrast(design: Design): { errors: string[]; warnings: string[] } {
  const c = effectiveDesignColors(design)
  const pairs: Array<[string, string, string]> = [
    ['body.color on body.paper', c.text, c.paper],
    ['table.headColor on table.headBg', c.headText, c.headBg],
    ['link.color on body.paper', c.link, c.paper],
    ['heading.color on body.paper', c.heading, c.paper],
  ]
  if (c.stripe !== null) pairs.push(['body.color on table.stripe', c.text, c.stripe])
  for (const [name, style] of Object.entries(design.blockStyles ?? {})) {
    const at = `blockStyles.${name}`
    if (style.bg !== undefined && style.color !== undefined) pairs.push([`${at}.color on ${at}.bg`, style.color, style.bg])
    if (style.kind !== 'table') continue
    if (style.headBg !== undefined && style.headColor !== undefined) pairs.push([`${at}.headColor on ${at}.headBg`, style.headColor, style.headBg])
    if (style.stripe !== undefined && style.stripe !== 'none') pairs.push([`${at}.color on ${at}.stripe`, style.color ?? c.text, style.stripe])
  }
  const errors: string[] = []
  const warnings: string[] = []
  for (const [label, fg, bg] of pairs) {
    const ratio = contrastRatio(fg, bg)
    const shown = Math.floor(ratio * 100) / 100
    if (ratio < DESIGN_CONTRAST_MIN) errors.push(`${label}: contrast ${shown}:1 is below ${DESIGN_CONTRAST_MIN}:1`)
    else if (ratio < DESIGN_CONTRAST_WARN) warnings.push(`${label}: contrast ${shown}:1 is below ${DESIGN_CONTRAST_WARN}:1 (hard to read)`)
  }
  return { errors, warnings }
}

/** 書体のキー → tokens.css の既存のスタック。書体名を値として受け取らない（任意の文字列を style に入れない）。 */
const FONT_STACKS = { default: 'var(--font-body)', mincho: 'var(--font-display)', gothic: 'var(--font-ui)' } as const
const CELL_PADDINGS = { compact: 'var(--space-1) var(--space-2)', normal: 'var(--space-2) var(--space-3)', roomy: 'var(--space-3) var(--space-4)' } as const

type CssVarSource = { d: Design; c: ReturnType<typeof effectiveDesignColors> }

/**
 * CSS 変数の対応表（ここ 1 か所）。キーが変数名、値は「検査済みのデザインから値を作る関数」で、undefined なら出さない
 * （tokens.css の既定が効く）。項目を足すときはここに 1 行足すだけにする（DESIGN_CSS_VARS も型もここから導く）。
 * 値は #rrggbb・数値・tokens.css の var() だけを返すこと。色は「実際に描かれる色」を出す（本文の色だけ変えたとき、
 * 見出し・リンク・表の見出し行もそれに従わせるため。コントラストの検査と同じ連鎖）。
 */
const CSS_VAR_TABLE = {
  '--design-body-font': ({ d }: CssVarSource) => (d.body?.font !== undefined ? FONT_STACKS[d.body.font] : undefined),
  '--design-body-size': ({ d }: CssVarSource) => (d.body?.size !== undefined ? `${Number(d.body.size)}px` : undefined),
  '--design-body-leading': ({ d }: CssVarSource) => (d.body?.leading !== undefined ? String(Number(d.body.leading)) : undefined),
  '--design-body-color': ({ d, c }: CssVarSource) => (d.body?.color !== undefined ? c.text : undefined),
  '--design-paper': ({ d, c }: CssVarSource) => (d.body?.paper !== undefined ? c.paper : undefined),
  '--design-heading-font': ({ d }: CssVarSource) =>
    d.heading?.font === undefined ? undefined : d.heading.font === 'body' ? FONT_STACKS[d.body?.font ?? 'default'] : FONT_STACKS[d.heading.font],
  '--design-heading-color': ({ d, c }: CssVarSource) => (d.heading?.color !== undefined || d.body?.color !== undefined ? c.heading : undefined),
  '--design-table-head-bg': ({ d, c }: CssVarSource) => (d.table?.headBg !== undefined ? c.headBg : undefined),
  '--design-table-head-color': ({ d, c }: CssVarSource) => (d.table?.headColor !== undefined || d.body?.color !== undefined ? c.headText : undefined),
  '--design-table-stripe': ({ d, c }: CssVarSource) => (d.table?.stripe !== undefined ? (c.stripe ?? 'transparent') : undefined),
  '--design-table-rule': ({ d }: CssVarSource) => d.table?.rule,
  '--design-table-cell-padding': ({ d }: CssVarSource) => (d.table?.padding !== undefined ? CELL_PADDINGS[d.table.padding] : undefined),
  '--design-link-color': ({ d, c }: CssVarSource) => (d.link?.color !== undefined || d.body?.color !== undefined ? c.link : undefined),
} as const satisfies Record<`--design-${string}`, (source: CssVarSource) => string | undefined>

export type DesignCssVar = keyof typeof CSS_VAR_TABLE
/** designToCssVars が作りうる変数の全部。web はこの名前だけを `var(--design-…, 今の値)` で受ける。 */
export const DESIGN_CSS_VARS = Object.keys(CSS_VAR_TABLE) as DesignCssVar[]

/**
 * デザインを `.prose` 要素の style に置く CSS 変数にする。対応表 CSS_VAR_TABLE から作るので、出るキーは DESIGN_CSS_VARS だけ。
 * 入力は毎回 designSchema で検査し直し、通らなければ空（標準の見た目）。
 */
export function designToCssVars(design: unknown): Partial<Record<DesignCssVar, string>> {
  const parsed = mergedDesignSchema.safeParse(design)
  if (!parsed.success) return {}
  const source: CssVarSource = { d: parsed.data, c: effectiveDesignColors(parsed.data) }
  const out: Partial<Record<DesignCssVar, string>> = {}
  for (const key of DESIGN_CSS_VARS) {
    const value = CSS_VAR_TABLE[key](source)
    if (value !== undefined) out[key] = value
  }
  return out
}

// --- 型の CSS 変数（decisions §43） ------------------------------------------------

/** 段落の型の内側の余白。地の色を付けた段落の文字が縁に付かないための固定の値（本文から選ばせない）。 */
const BLOCK_PADDING = 'var(--space-3) var(--space-4)'

/**
 * 型が置く CSS 変数の対応表（ここ 1 か所）。表の項目はデザイン全体の --design-table-* と同じ名前を表の要素に置き直す
 * （要素に近い方が勝つので CSS を増やさずに済む）。地・文字・余白は --design-block-*。リンクの色は寄せるときだけ置く。
 */
export const BLOCK_STYLE_CSS_VARS = [
  '--design-block-bg',
  '--design-block-color',
  '--design-block-padding',
  '--design-table-head-bg',
  '--design-table-head-color',
  '--design-table-stripe',
  '--design-table-rule',
  '--design-table-cell-padding',
  '--design-link-color',
] as const
export type BlockStyleCssVar = (typeof BLOCK_STYLE_CSS_VARS)[number]

/** スライドで効かせない変数（デザイン全体と同じく、大きさに関わるものは外す）。段落の余白は地の縁取りなので残す。 */
const BLOCK_SLIDE_SKIPPED: ReadonlySet<BlockStyleCssVar> = new Set(['--design-table-cell-padding'])

/**
 * 名前から型を引く。本文から来た名前なので、形を確かめ直し、自分の項目だけを見る（`constructor` などで Object の
 * 中身を拾わない。team/12 §3）。種類が違えば null。
 */
export function findBlockStyle(design: Design, kind: BlockStyleKind, name: string): BlockStyle | null {
  if (!DESIGN_NAME_PATTERN.test(name)) return null
  const styles = design.blockStyles
  if (styles === undefined || !Object.hasOwn(styles, name)) return null
  const style = styles[name]!
  return style.kind === kind ? style : null
}

/**
 * 表・段落の要素に置く CSS 変数（画面・書き出し・印刷・スライドが同じ関数を使う）。design は重ねた後のデザイン。
 * 毎回スキーマで検査し直し、値は #rrggbb・transparent・tokens.css の var() だけを返す。引けなければ null。
 * - 表に地を付けたら、見出し行・縞も型の中で決める（ページのデザインの見出し文字・縞を型の地の上に重ねない）。
 * - 縞は描く時点の文字色と比べ、3:1 未満なら縞だけ捨てる（重ねた先の文字色は保存時に分からないため）。
 * - リンクの色が型の地と 3:1 未満なら型の文字色に寄せる（下線は固定なので、リンクだと分かることは変わらない）。
 */
export function blockStyleVars(design: unknown, kind: BlockStyleKind, name: string, options: { slide?: boolean } = {}): Partial<Record<BlockStyleCssVar, string>> | null {
  const parsed = mergedDesignSchema.safeParse(design)
  if (!parsed.success) return null
  const style = findBlockStyle(parsed.data, kind, name)
  if (style === null) return null
  const page = effectiveDesignColors(parsed.data)
  const out: Partial<Record<BlockStyleCssVar, string>> = {}
  const text = style.color ?? page.text
  if (style.bg !== undefined && style.color !== undefined) {
    out['--design-block-bg'] = style.bg
    out['--design-block-color'] = style.color
    if (contrastRatio(page.link, style.bg) < DESIGN_CONTRAST_MIN) out['--design-link-color'] = style.color
  }
  if (style.kind === 'paragraph') {
    out['--design-block-padding'] = BLOCK_PADDING
  } else {
    if (style.headBg !== undefined && style.headColor !== undefined) {
      out['--design-table-head-bg'] = style.headBg
      out['--design-table-head-color'] = style.headColor
    } else if (style.bg !== undefined && style.color !== undefined) {
      out['--design-table-head-bg'] = 'transparent'
      out['--design-table-head-color'] = style.color
    }
    if (style.stripe !== undefined && style.stripe !== 'none' && contrastRatio(text, style.stripe) >= DESIGN_CONTRAST_MIN) out['--design-table-stripe'] = style.stripe
    else if (style.stripe !== undefined || style.bg !== undefined) out['--design-table-stripe'] = style.bg ?? 'transparent'
    if (style.rule !== undefined) out['--design-table-rule'] = style.rule
    if (style.padding !== undefined) out['--design-table-cell-padding'] = CELL_PADDINGS[style.padding]
  }
  if (options.slide) for (const key of BLOCK_SLIDE_SKIPPED) delete out[key]
  return out
}

/** 型の見本（default に入れる候補。設定画面の「見本の型を足す」が使う）。色は既存の色見本（designForm）の並びから選んでいる。 */
export function sampleBlockStyles(): Record<string, BlockStyle> {
  return {
    report: { label: '報告書', kind: 'table', headBg: '#1f3a5f', headColor: '#ffffff', rule: '#9fb3c8' },
    'pale-blue': { label: '淡い青', kind: 'table', bg: '#eef3f8', color: '#1f2933', headBg: '#d6e2ef', headColor: '#1f3a5f', rule: '#9fb3c8' },
    striped: { label: '縞', kind: 'table', stripe: '#eef3f8', rule: '#d3d0cd' },
    strong: { label: '強調', kind: 'table', headBg: '#241e1a', headColor: '#ffffff', rule: '#241e1a' },
    caution: { label: '注意の段落', kind: 'paragraph', bg: '#f5efe0', color: '#3d2a14' },
    quiet: { label: '控えめな段落', kind: 'paragraph', bg: '#ececec', color: '#3f3f3f' },
  }
}

// --- 書き出しファイル ------------------------------------------------------------

export const DESIGN_FILE_FORMAT = 'synapstor-design'

export const designFileSchema = z.strictObject({
  format: z.literal(DESIGN_FILE_FORMAT),
  version: z.literal(1),
  name: z.string().regex(DESIGN_NAME_PATTERN, 'name must match ^[a-z0-9][a-z0-9-]{0,39}$'),
  title: z.string().max(200).optional(),
  design: designSchema,
})
export type DesignFile = z.infer<typeof designFileSchema>

export function toDesignFile(name: string, design: Design, title?: string): DesignFile {
  return { format: DESIGN_FILE_FORMAT, version: 1, name, ...(title !== undefined && title !== '' ? { title } : {}), design }
}

/** 取り込むファイルの検査。文字列なら大きさを先に見てから JSON として読む（巨大な貼り付けを解析しない）。 */
export function parseDesignFile(input: unknown): { ok: true; file: DesignFile } | { ok: false; errors: string[] } {
  let value = input
  if (typeof input === 'string') {
    if (new TextEncoder().encode(input).length > DESIGN_JSON_MAX_BYTES) return { ok: false, errors: [`file exceeds ${DESIGN_JSON_MAX_BYTES} bytes`] }
    try {
      value = JSON.parse(input)
    } catch {
      return { ok: false, errors: ['not valid JSON'] }
    }
  }
  const result = designFileSchema.safeParse(value)
  if (result.success) return { ok: true, file: result.data }
  return { ok: false, errors: result.error.issues.map((issue) => `${issue.path.length > 0 ? issue.path.join('.') : '(root)'}: ${issue.message}`) }
}

/**
 * 本文の検査（書き込みの検査・一覧・Web の表示が共通に使う）。取り出し → 大きさ → JSON → スキーマ → コントラスト。
 * 件数の上限は DB を数えないと分からないので core の側で見る。
 */
export function validateDesignBody(body: string): { ok: true; design: Design; warnings: string[] } | { ok: false; errors: string[] } {
  const extracted = extractDesignJson(body)
  if (!extracted.ok) return { ok: false, errors: [extracted.error] }
  if (new TextEncoder().encode(extracted.json).length > DESIGN_JSON_MAX_BYTES) {
    return { ok: false, errors: [`the ${DESIGN_FENCE} JSON exceeds ${DESIGN_JSON_MAX_BYTES} bytes`] }
  }
  let json: unknown
  try {
    json = JSON.parse(extracted.json)
  } catch (error) {
    return { ok: false, errors: [`the ${DESIGN_FENCE} block is not valid JSON: ${(error as Error).message}`] }
  }
  const parsed = parseDesign(json)
  if (!parsed.ok) return parsed
  const contrast = checkDesignContrast(parsed.design)
  if (contrast.errors.length > 0) return { ok: false, errors: contrast.errors }
  return { ok: true, design: parsed.design, warnings: contrast.warnings }
}

/** デザインを入れたノードの本文の雛形（Web の「新規」「取り込み」と core のテストが同じ形で作る）。 */
export function designBody(design: Design): string {
  return `\`\`\`${DESIGN_FENCE}\n${JSON.stringify(design, null, 2)}\n\`\`\`\n`
}

// --- REST ------------------------------------------------------------------------

export interface DesignView {
  name: string
  path: string
  id: string
  rev: number
  title: string | null
  status: NodeStatus
  design: Design
}

export interface InvalidDesignView {
  name: string
  path: string
  errors: string[]
}
