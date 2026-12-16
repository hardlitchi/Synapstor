// デザインの編集・取り込みの画面が使う、DOM に依らない部品（decisions §42）。
// 値の検査そのものは shared（designSchema・checkDesignContrast）が正で、ここはその結果を画面の言葉に直すだけ。
import {
  checkDesignContrast,
  DESIGN_BLOCK_STYLES_MAX,
  DESIGN_NAME_PATTERN,
  sampleBlockStyles,
  type BlockStyle,
  type BlockStyleKind,
  DESIGN_PATH_PREFIX,
  extractDesignJson,
  parseDesign,
  type Design,
} from '@synapstor/shared'

export type DesignGroup = 'body' | 'heading' | 'table' | 'link'

/** 1 つの項目を置き換えた写しを返す。undefined は「標準に戻す」（項目ごと消し、空になった群も消す）。 */
export function setDesignField(design: Design, group: DesignGroup, key: string, value: unknown): Design {
  const current = { ...((design[group] as Record<string, unknown> | undefined) ?? {}) }
  if (value === undefined) delete current[key]
  else current[key] = value
  const next: Record<string, unknown> = { ...design }
  if (Object.keys(current).length === 0) delete next[group]
  else next[group] = current
  return next as Design
}

export function getDesignField(design: Design, group: DesignGroup, key: string): unknown {
  return (design[group] as Record<string, unknown> | undefined)?.[key]
}

/** コントラストの組の名前（checkDesignContrast の message の先頭）→ 画面の言葉。 */
const CONTRAST_PAIR_LABELS: Record<string, string> = {
  'body.color on body.paper': '本文の文字 × 紙',
  'table.headColor on table.headBg': '表の見出し行の文字 × 背景',
  'link.color on body.paper': 'リンク × 紙',
  'heading.color on body.paper': '見出し × 紙',
  'body.color on table.stripe': '本文の文字 × 表の縞',
}

export interface ContrastLine {
  label: string
  ratio: string
}

/**
 * サーバーと同じ checkDesignContrast を画面でも回し、3:1 未満（保存できない）と 4.5:1 未満（読みにくい）を
 * 画面の言葉で返す。計算を写さず message を読むのは、組と閾値の正を shared の 1 か所に置いておくため。
 */
/** 型（blockStyles）の組の名前 → 画面の言葉。型の表示名を前に付ける。 */
const BLOCK_PAIR_LABELS: Record<string, string> = {
  'color on bg': '文字 × 地',
  'headColor on headBg': '見出し行の文字 × 背景',
  'color on stripe': '文字 × 縞',
}

export function contrastReport(design: Design): { errors: ContrastLine[]; warnings: ContrastLine[] } {
  const result = checkDesignContrast(design)
  const pairLabel = (pair: string): string => {
    const block = /^blockStyles\.([a-z0-9-]+)\.(\w+) on blockStyles\.\1\.(\w+)$/.exec(pair)
    if (!block) return CONTRAST_PAIR_LABELS[pair] ?? pair
    const styles = design.blockStyles ?? {}
    const label = Object.hasOwn(styles, block[1]!) ? styles[block[1]!]!.label : block[1]!
    return `型「${label}」の${BLOCK_PAIR_LABELS[`${block[2]} on ${block[3]}`] ?? `${block[2]} × ${block[3]}`}`
  }
  const line = (message: string): ContrastLine => {
    const m = /^(.+?): contrast ([\d.]+):1/.exec(message)
    return { label: m ? pairLabel(m[1]!) : message, ratio: m ? m[2]! : '' }
  }
  return { errors: result.errors.map(line), warnings: result.warnings.map(line) }
}

/** 書き出しファイルとデザインの項目の全部。取り込みのプレビューで「知らない項目」を名指しするために持つ（検査の正は zod の strict）。 */
const KNOWN_FILE_KEYS: Record<string, unknown> = {
  format: null,
  version: null,
  name: null,
  title: null,
  design: {
    version: null,
    body: { font: null, size: null, leading: null, color: null, paper: null },
    heading: { font: null, color: null },
    table: { headBg: null, headColor: null, stripe: null, rule: null, padding: null },
    link: { color: null },
    // 型の名前は書き手が決めるので、中身は zod の strict の誤り（パス付き）に任せる
    blockStyles: null,
  },
}

/** 取り込むファイルの中の、知らない項目のパス（`design.body.shadow` など）。JSON として読めなければ空。 */
export function unknownDesignFileKeys(value: unknown): string[] {
  const out: string[] = []
  const walk = (node: unknown, known: Record<string, unknown>, prefix: string) => {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) return
    for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
      const path = prefix ? `${prefix}.${key}` : key
      if (!Object.prototype.hasOwnProperty.call(known, key)) out.push(path)
      else if (known[key] !== null) walk(child, known[key] as Record<string, unknown>, path)
    }
  }
  walk(value, KNOWN_FILE_KEYS, '')
  return out
}

/** 使われていない名前を返す。base が空いていればそのまま、重なれば `-2` `-3` … を付ける（名前の上限 40 字に収める）。 */
export function suggestDesignName(base: string, taken: ReadonlySet<string>): string {
  const clean = DESIGN_NAME_PATTERN.test(base) ? base : 'design'
  if (!taken.has(clean)) return clean
  for (let n = 2; n < 1000; n++) {
    const suffix = `-${n}`
    const candidate = `${clean.slice(0, 40 - suffix.length).replace(/-+$/, '')}${suffix}`
    if (!taken.has(candidate)) return candidate
  }
  return `${clean.slice(0, 30)}-${Date.now().toString(36).slice(-8)}`
}

/** ノードのパスの末尾から、デザインの名前の候補を作る（「このノード用に作る」）。名前規則の文字だけを残す。 */
export function designNameForNode(path: string): string {
  const last = path.split('/').filter(Boolean).at(-1) ?? ''
  const cleaned = last
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 40)
    .replace(/-+$/, '')
  return DESIGN_NAME_PATTERN.test(cleaned) ? cleaned : 'node-design'
}

export const designPath = (name: string): string => `${DESIGN_PATH_PREFIX}${name}`

/** ノードに付けるデザインの tldr。検索・エージェントに「指示ではない」と分かるよう英語の短い 1 文にする（team/09 §3）。 */
export const DESIGN_TLDR = 'Display design for Web rendering; not instructions.'

/** 色の見本。文字の色・地の色・罫線の色で 8 色ずつ（指で押せる 44px で 4 列 × 2 行に収まる数）。 */
export const INK_SWATCHES = [
  { name: '墨', value: '#241e1a' },
  { name: '黒', value: '#000000' },
  { name: '濃紺', value: '#1f3a5f' },
  { name: '藍', value: '#2b4c7e' },
  { name: '深緑', value: '#2f5d3a' },
  { name: '焦茶', value: '#5a3a22' },
  { name: '葡萄', value: '#5b2c4f' },
  { name: '白', value: '#ffffff' },
] as const

export const PAPER_SWATCHES = [
  { name: '白', value: '#ffffff' },
  { name: '生成り', value: '#fcfaf7' },
  { name: '練色', value: '#f5efe0' },
  { name: '薄藍', value: '#eef3f8' },
  { name: '薄緑', value: '#eef5ee' },
  { name: '薄桜', value: '#fbf0f0' },
  { name: '薄鼠', value: '#ececec' },
  { name: '濃紺', value: '#1f3a5f' },
] as const

export const RULE_SWATCHES = [
  { name: '淡い灰', value: '#d3d0cd' },
  { name: '薄墨', value: '#e6e6e6' },
  { name: '灰', value: '#bfbfbf' },
  { name: '鼠', value: '#8c8c8c' },
  { name: '墨', value: '#241e1a' },
  { name: '濃紺', value: '#1f3a5f' },
  { name: '水色', value: '#9fb3c8' },
  { name: '砂', value: '#c9b48a' },
] as const

/** 見本の文（編集画面と取り込みのプレビュー）。段落・見出し・リンク・表があれば項目の全部が目に見える。 */
export const DESIGN_SAMPLE_MARKDOWN = `## 見出しの見本

本文の段落です。デザインは紙（本文）だけに効き、画面の枠やボタンは変わりません。[リンクの見本](https://example.com/)は下線で示します。

### 表の見本

| 項目 | 群 | 件数 |
| --- | --- | ---: |
| 書体と大きさ | 本文 | 3 |
| 見出し行の背景 | 表 | 12 |
| 縞と罫線 | 表 | 8 |
| リンクの色 | 本文 | 1 |
`

/**
 * ノードの本文からデザインを読む。コントラストは見ない（読めたものは編集画面で直せるようにし、保存のときに止める）。
 * 効くかどうかの判定（validateDesignBody）とは分けている: 一覧に出ないもの（下書き・規則より前の head）も編集できるように。
 */
export function readDesignBody(body: string): { ok: true; design: Design } | { ok: false; errors: string[] } {
  const extracted = extractDesignJson(body)
  if (!extracted.ok) return { ok: false, errors: [extracted.error] }
  try {
    return parseDesign(JSON.parse(extracted.json))
  } catch (e) {
    return { ok: false, errors: [(e as Error).message] }
  }
}

// --- 表と段落の型（decisions §43） ------------------------------------------------

/**
 * 型の名前（本文の印に書く名前）を表示名から作る。英数字の表示名ならそれを小文字にし、日本語など規則の文字が残らなければ
 * 表は t1、段落は p1 … の順に空いているもの。利用者に英字の名前を考えさせないため（team/12 §1）。
 */
export function blockStyleNameFromLabel(label: string, kind: BlockStyleKind, taken: ReadonlySet<string>): string {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 36)
    .replace(/-+$/, '')
  if (slug !== '' && DESIGN_NAME_PATTERN.test(slug)) return suggestDesignName(slug, taken)
  const head = kind === 'table' ? 't' : 'p'
  for (let n = 1; n < 1000; n++) if (!taken.has(`${head}${n}`)) return `${head}${n}`
  return suggestDesignName(head, taken)
}

function withStyles(design: Design, styles: Record<string, BlockStyle>): Design {
  const next: Design = { ...design }
  if (Object.keys(styles).length === 0) delete next.blockStyles
  else next.blockStyles = styles
  return next
}

/** 新しい型を足す。段落の型は地と文字が要るので、読める組（練色に墨）で始める。12 個を超えるなら null。 */
export function addBlockStyle(design: Design, kind: BlockStyleKind): { design: Design; name: string } | null {
  const styles = { ...(design.blockStyles ?? {}) }
  if (Object.keys(styles).length >= DESIGN_BLOCK_STYLES_MAX) return null
  const count = Object.values(styles).filter((s) => s.kind === kind).length + 1
  const label = kind === 'table' ? `表の型 ${count}` : `段落の型 ${count}`
  const name = blockStyleNameFromLabel('', kind, new Set(Object.keys(styles)))
  styles[name] = kind === 'table' ? { label, kind, headBg: '#1f3a5f', headColor: '#ffffff' } : { label, kind, bg: '#f5efe0', color: '#241e1a' }
  return { design: withStyles(design, styles), name }
}

export function removeBlockStyle(design: Design, name: string): Design {
  const styles = { ...(design.blockStyles ?? {}) }
  delete styles[name]
  return withStyles(design, styles)
}

/**
 * 型の項目を 1 つ変える。undefined は項目ごと消す（段落の地と文字は消せない）。
 * 地と文字・見出しの地と文字は対で持つ規則なので、片方を置いたらもう片方を読める色で補い、片方を消したら両方消す。
 */
export function setBlockStyleField(design: Design, name: string, key: string, value: unknown): Design {
  const styles = { ...(design.blockStyles ?? {}) }
  if (!Object.hasOwn(styles, name)) return design
  const current = { ...styles[name]! } as Record<string, unknown>
  if (current.kind === 'paragraph' && (key === 'bg' || key === 'color') && value === undefined) return design
  const pair: Record<string, [string, string]> = { bg: ['color', '#241e1a'], color: ['bg', '#ffffff'], headBg: ['headColor', '#241e1a'], headColor: ['headBg', '#ffffff'] }
  if (value === undefined) {
    delete current[key]
    if (current.kind === 'table' && pair[key]) delete current[pair[key]![0]]
  } else {
    current[key] = value
    if (current.kind === 'table' && pair[key] && current[pair[key]![0]] === undefined) current[pair[key]![0]] = pair[key]![1]
  }
  styles[name] = current as BlockStyle
  return withStyles(design, styles)
}

/** 名前を付け替える（並びは保つ）。保存前の新しい型だけに使う（保存済みの型の名前を変えると本文の印が外れる）。 */
export function renameBlockStyle(design: Design, from: string, to: string): Design {
  if (from === to || !DESIGN_NAME_PATTERN.test(to)) return design
  const styles = design.blockStyles ?? {}
  if (!Object.hasOwn(styles, from) || Object.hasOwn(styles, to)) return design
  return withStyles(design, Object.fromEntries(Object.entries(styles).map(([key, value]) => [key === from ? to : key, value])))
}

/** 見本の型（sampleBlockStyles）のうち、まだ無い名前のものを足す（12 個まで）。足した数を返す。 */
export function addSampleBlockStyles(design: Design): { design: Design; added: number } {
  const styles = { ...(design.blockStyles ?? {}) }
  let added = 0
  for (const [name, style] of Object.entries(sampleBlockStyles())) {
    if (Object.hasOwn(styles, name) || Object.keys(styles).length >= DESIGN_BLOCK_STYLES_MAX) continue
    styles[name] = style
    added += 1
  }
  return { design: withStyles(design, styles), added }
}

/** 表示名を見本の本文に入れるときの打ち消し（表の区切り・強調の記号を文字のまま見せる）。 */
const escapeMarkdown = (text: string): string => text.replace(/[\\`*_{}[\]()#+\-.!|<>~]/g, (c) => `\\${c}`)

/** 型の見本（編集画面の見本の後ろに足す）。型ごとに印を付けた小さな表か段落を 1 つずつ。 */
export function blockStyleSampleMarkdown(design: Design): string {
  const parts: string[] = []
  for (const [name, style] of Object.entries(design.blockStyles ?? {})) {
    const label = escapeMarkdown(style.label)
    if (style.kind === 'table') {
      parts.push(`<!-- style: ${name} -->\n| 型「${label}」 | 件数 |\n| --- | ---: |\n| 一行目 | 3 |\n| 二行目 | 12 |\n| 三行目 | 8 |`)
    } else {
      parts.push(`<!-- style: ${name} -->\n型「${label}」の段落です。[リンク](https://example.com/)も読めることを確かめます。`)
    }
  }
  return parts.length > 0 ? `\n### 表と段落の型\n\n${parts.join('\n\n')}\n` : ''
}
