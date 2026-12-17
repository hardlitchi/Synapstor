/**
 * 行の判定（段の始まり・フェンス・HTML のかたまり・表・箇条書き）と、参照の定義集め。
 * block.ts の本体から切り出したもの。serializer と往復の確認からも使う。
 */
import { normalizeLabel, parseDestination } from './scan.js'
import { parseMathBlockOpen } from './spec/math.js'
import type { InlineContext, LinkReference, TableAlign } from './types.js'

/* ---------------------------------------------------------------------------
 * 行の判定（serializer・往復の確認からも使う）
 * ------------------------------------------------------------------------- */

export const isBlank = (line: string): boolean => line.trim() === ''

/** 行頭の空白の幅（タブは 4 の倍数まで進める。CommonMark と同じ数えかた）。 */
export function leadingWidth(line: string): number {
  let w = 0
  for (const ch of line) {
    if (ch === ' ') w++
    else if (ch === '\t') w += 4 - (w % 4)
    else break
  }
  return w
}

/** 行頭から幅 n ぶんの空白を外す（足りなければあるだけ）。 */
export function dedent(line: string, n: number): string {
  let w = 0
  let k = 0
  while (k < line.length && w < n) {
    const ch = line[k]
    if (ch === ' ') w++
    else if (ch === '\t') {
      const next = w + 4 - (w % 4)
      if (next > n) break
      w = next
    } else break
    k++
  }
  return line.slice(k)
}

export interface FenceInfo {
  char: '`' | '~'
  length: number
  indent: string
  info: string
}

/** 行がコードフェンスの開きか（vellum の parseFenceStart と同じ条件 + バッククォートの info に ` を許さない）。 */
export function parseFenceStart(line: string): FenceInfo | null {
  const m = line.match(/^( {0,3})(`{3,}|~{3,})(.*)$/)
  if (!m) return null
  const fenceStr = m[2]!
  const info = m[3]!
  if (fenceStr[0] === '`' && info.includes('`')) return null
  return { char: fenceStr[0] as '`' | '~', length: fenceStr.length, indent: m[1]!, info }
}

/** 行が開きフェンスに対応する閉じか。 */
export function isFenceEnd(line: string, start: { char: string; length: number }): boolean {
  const m = line.match(/^( {0,3})(`{3,}|~{3,})[ \t]*$/)
  if (!m) return false
  return m[2]![0] === start.char && m[2]!.length >= start.length
}

export const ATX = /^( {0,3})(#{1,6})(?=[ \t]|$)(.*)$/
export const THEMATIC = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/
export const QUOTE = /^ {0,3}>/
export const LIST_ITEM = /^([ \t]*)([-*+]|\d{1,9}[.)])(?:([ \t]+)([^ \t\n].*)?)?$/
export const FOOTNOTE_DEF = /^ {0,3}\[\^([^\]\s]+)\]:([ \t]*)((?:[^ \t\n].*)?)$/
export const LINK_DEF = /^ {0,3}\[((?:[^\]\\\n]|\\.)+)\]:[ \t]*((?:[^ \t\n].*)?)$/
export const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/
export const TABLE_DELIM = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*(?:\|[ \t]*)?$/

/**
 * 段を作る HTML のタグ名（vellum と同じ。CommonMark の HTML ブロック 1〜6 に相当）。
 * `<b>` や `<span>` のような文中のタグはここに入れない（段落の一部として parseInline が拾う）。
 */
const HTML_BLOCK_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'body', 'caption', 'center', 'col', 'colgroup',
  'dd', 'details', 'dialog', 'dir', 'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure',
  'footer', 'form', 'frame', 'frameset', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'head', 'header',
  'hr', 'html', 'iframe', 'legend', 'li', 'link', 'main', 'menu', 'nav', 'ol', 'optgroup',
  'option', 'p', 'picture', 'pre', 'script', 'section', 'source', 'style', 'summary', 'table',
  'tbody', 'td', 'tfoot', 'th', 'thead', 'title', 'tr', 'track', 'ul', 'video',
])

/** 閉じタグを持たないタグ。深さを数えるときに勘定へ入れない。 */
const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
])

/** その行が「生の HTML のかたまり」の始まりか（vellum と同じ）。 */
export function isHtmlBlockStart(line: string): boolean {
  const t = line.replace(/^ {0,3}/, '')
  if (t.startsWith('<!--')) return true
  const open = t.match(/^<\/?([a-zA-Z][a-zA-Z0-9-]*)(?:[\s/>]|$)/)
  return open !== null && HTML_BLOCK_TAGS.has(open[1]!.toLowerCase())
}

/**
 * 生の HTML のかたまりがどの行で終わるか（vellum の htmlBlockEnd をそのまま）。
 *   ・囲むタグで始まっているとき … 対応する閉じタグの行まで（あいだに空行があっても 1 つのまま。
 *     別々に預かると閉じていない断片になり、表示前の整形で囲み自体が消えてしまうため）
 *   ・それ以外（`<hr>` や HTML コメント） … 次の空行の手前まで
 * 閉じタグが最後まで見つからないときは、飲み込みすぎないよう空行までに戻す。
 */
export function htmlBlockEnd(lines: string[], start: number): number {
  let plainEnd = start
  while (plainEnd + 1 < lines.length && !isBlank(lines[plainEnd + 1]!)) plainEnd++

  const first = lines[start]!.trim()
  if (first.startsWith('<!--')) {
    for (let j = start; j < lines.length; j++) if (lines[j]!.includes('-->')) return j
    return plainEnd
  }

  const open = first.match(/^<([a-zA-Z][a-zA-Z0-9-]*)/)
  if (!open) return plainEnd
  const name = open[1]!.toLowerCase()
  if (VOID_TAGS.has(name)) return plainEnd

  // 動的 RegExp を作らず文字列走査でタグの開閉を数える
  const openPrefix = `<${name}`
  const closePrefix = `</${name}`
  let depth = 0
  for (let j = start; j < lines.length; j++) {
    depth += countHtmlTag(lines[j]!, openPrefix, '/>')
    depth -= countHtmlTag(lines[j]!, closePrefix, '>')
    if (depth <= 0) return j
  }
  return plainEnd
}

function countHtmlTag(line: string, prefix: string, boundaryChars: string): number {
  const lower = line.toLowerCase()
  let count = 0
  let from = 0
  while (from < lower.length) {
    const at = lower.indexOf(prefix, from)
    if (at === -1) break
    const next = lower[at + prefix.length]
    if (next === undefined || /\s/.test(next) || boundaryChars.includes(next)) count++
    from = at + prefix.length
  }
  return count
}

/** 表の 1 行をセルに分ける。`\|` は区切りにしない（GFM）。セルは前後の空白を除く。 */
export function splitTableRow(line: string): string[] {
  let s = line.trim()
  if (s.startsWith('|')) s = s.slice(1)
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1)
  const cells: string[] = []
  let cur = ''
  for (let k = 0; k < s.length; k++) {
    const ch = s[k]!
    if (ch === '\\' && s[k + 1] === '|') {
      cur += '\\|'
      k++
    } else if (ch === '|') {
      cells.push(cur.trim())
      cur = ''
    } else cur += ch
  }
  cells.push(cur.trim())
  return cells
}

export function parseAlign(cell: string): TableAlign {
  const c = cell.trim()
  const l = c.startsWith(':')
  const r = c.endsWith(':')
  return l && r ? 'center' : l ? 'left' : r ? 'right' : null
}

/** 表の始まり（この行が見出し行で、次の行が区切り行）か。列の数がそろっていること（GFM）。 */
export function isTableStart(lines: string[], i: number): boolean {
  const head = lines[i]
  const delim = lines[i + 1]
  if (head === undefined || delim === undefined) return false
  if (!head.includes('|') || !TABLE_DELIM.test(delim)) return false
  if (!head.includes('|') && !delim.includes('|')) return false
  return splitTableRow(head).length === splitTableRow(delim).length
}

export interface ListMarker {
  indentRaw: string
  marker: string
  spacing: string
  content: string
  ordered: boolean
}

export function matchListItem(line: string): ListMarker | null {
  const m = line.match(LIST_ITEM)
  if (!m) return null
  if (leadingWidth(m[1]!) > 3) return null
  return { indentRaw: m[1]!, marker: m[2]!, spacing: m[3] ?? '', content: m[4] ?? '', ordered: /\d/.test(m[2]!) }
}

/** 中身の開始桁（箇条書きの 2 行目以降の字下げ）。parse と serialize で同じ式を使う。 */
export function listContentColumn(indentRaw: string, marker: string, spacing: string): number {
  const sp = leadingWidth(spacing)
  // マーカーの後ろに 5 つ以上空白があるときは CommonMark では 1 つ目だけが区切り。ここでは素直に数える
  return leadingWidth(indentRaw) + marker.length + Math.max(1, sp)
}

/**
 * 段落の続きを止める行か（新しい段がそこから始まるか）。
 * CommonMark の「段落を中断できる段」に合わせている。番号付きリストは 1 から始まるときだけ、
 * 箇条書きは中身があるときだけ段落を中断できる（文中の「2. 」などで段落が切れないように）。
 */
export function interruptsParagraph(lines: string[], i: number): boolean {
  const line = lines[i]!
  if (isBlank(line)) return true
  if (leadingWidth(line) >= 4) return false
  if (ATX.test(line) || THEMATIC.test(line) || QUOTE.test(line)) return true
  if (parseFenceStart(line)) return true
  if (parseMathBlockOpen(line.trim()) !== null) return true
  if (isHtmlBlockStart(line)) return true
  const item = matchListItem(line)
  if (item && item.content.trim() !== '' && (!item.ordered || /^1[.)]$/.test(item.marker))) return true
  if (isTableStart(lines, i)) return true
  return false
}

/** 段の始まりになる行か（箇条書きの怠惰な続き行を判定するため）。 */
export function startsBlock(lines: string[], i: number): boolean {
  const line = lines[i]!
  return interruptsParagraph(lines, i) || matchListItem(line) !== null || FOOTNOTE_DEF.test(line)
}

/* ---------------------------------------------------------------------------
 * 参照リンク・脚注の定義を先に集める
 * ------------------------------------------------------------------------- */

/**
 * 本文全体から参照リンクと脚注の定義を集める。
 * 定義は使う場所より後ろに書けるので、段落を読む前に一度ざっと見ておく必要がある。
 * 引用・箇条書きの中の定義も拾えるよう、行頭の `>` やマーカーは無視して探す。
 */
export function collectDefinitions(lines: string[]): InlineContext {
  const refs = new Map<string, LinkReference>()
  const footnotes = new Set<string>()
  let fence: FenceInfo | null = null
  for (const raw of lines) {
    const line = raw.replace(/^(?:[ \t]*>[ ]?)+/, '')
    if (fence) {
      if (isFenceEnd(line.trimStart(), fence)) fence = null
      continue
    }
    const f = parseFenceStart(line.trimStart())
    if (f) {
      fence = f
      continue
    }
    const fn = line.trimStart().match(FOOTNOTE_DEF)
    if (fn) {
      footnotes.add(normalizeLabel(fn[1]!))
      continue
    }
    const def = line.match(/^[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]*)?\[((?:[^\]\\\n]|\\.)+)\]:[ \t]*((?:[^ \t\n].*)?)$/)
    if (def && !def[1]!.startsWith('^')) {
      const dest = parseDestination(def[2]!)
      const key = normalizeLabel(def[1]!)
      if (dest && dest.href !== '' && !refs.has(key)) {
        refs.set(key, dest.title === undefined ? { href: dest.href } : { href: dest.href, title: dest.title })
      }
    }
  }
  return { refs, footnotes }
}
