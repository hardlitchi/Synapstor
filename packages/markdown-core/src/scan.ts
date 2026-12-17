/**
 * 文中の記法を読むための道具（文字の分類・区切り記号の判定・括弧の対応・リンクの宛先）。
 * inline.ts の走査本体から切り出したもの。状態を持たない関数と正規表現だけを置く。
 */
import { INLINE_MATH_PATTERN } from './spec/math.js'
import type { InlineContext } from './types.js'

/** バックスラッシュで打ち消せる記号（CommonMark: ASCII の句読点すべて）。 */
export const ASCII_PUNCT = /[!-/:-@[-`{-~]/
const UNICODE_PUNCT = /[\p{P}\p{S}]/u
export const WHITESPACE = /\s/

export const HTML_ELEMENT_TAG = /<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s(?:[^<>"']|"[^"]*"|'[^']*')*)?\/?>/y
export const HTML_TAG = /<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s(?:[^<>"']|"[^"]*"|'[^']*')*)?\/?>|<!--[\s\S]*?-->/y
export const ENTITY = /&(?:[a-zA-Z][a-zA-Z0-9]{1,31}|#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6});/y
export const URI_AUTOLINK = /<([a-zA-Z][a-zA-Z0-9+.-]{1,31}:[^\s<>]*)>/y
export const EMAIL_AUTOLINK = /<([a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*)>/y
export const BADGE = /!badge\[([^\]\n]+)\](?:\{([^}\n]+)\})?/y
// 中身と別名は `[` で打ち切る。打ち切らないと `[[[[…` の 1 行で開始位置ごとに行末まで読み直し、長さの 2 乗になる
// （取り込んだ他人の本文や貼り付けで画面と serve が止まる）。`[` を含む wikilink は Obsidian でも書けない
export const WIKILINK = /\[\[([^[\]|\n]+)(?:\|([^[\]\n]+))?\]\]/y
export const MATH_TICK = /\$`([^`\n]+)`\$/y
// spec/math.ts の INLINE_MATH_PATTERN（g フラグ）を、位置を固定して当てる版にする
export const MATH_DOLLAR = new RegExp(INLINE_MATH_PATTERN.source, 'y')
/**
 * GFM の自動リンク拡張（裸の URL）。synapstor://node/<id> も拾う（ノード参照を本文に
 * そのまま貼る書きかたをエージェントがよく使うため。GitHub では素の文字になる）。
 * GFM は空白まで URL に含めるが、和文の「、」「。」「（」などの全角記号で止める
 * （日本語の文中に URL を書くと句読点まで URL になってしまうため。表示だけの違いで往復には影響しない）。
 */
export const BARE_URL = /(?:https?:\/\/|www\.|synapstor:\/\/)[^\s<\u3000-\u303f\uff00-\uffef]+/iy

export const EMPTY_CONTEXT: InlineContext = { refs: new Map(), footnotes: new Set() }

/** 参照名の正規化（CommonMark: 大文字小文字と空白の違いを同一視する）。 */
export function normalizeLabel(label: string): string {
  return label.trim().replace(/\s+/g, ' ').toLowerCase()
}

/** CommonMark のバックスラッシュエスケープを外す。 */
export function unescapeMarkdown(s: string): string {
  return s.replace(/\\([!-/:-@[-`{-~])/g, '$1')
}

const isWs = (c: string | undefined): boolean => c === undefined || WHITESPACE.test(c)
const isPunct = (c: string | undefined): boolean => c !== undefined && UNICODE_PUNCT.test(c)

/**
 * 区切り記号の並び（`**` など）が開き／閉じになれるか（CommonMark の flanking 規則）。
 * 日本語では `**「重要」**です` の閉じが閉じにならない（GitHub でも同じ）。表示を GitHub と
 * そろえることを優先して、規則は変えていない。
 */
export function flanking(text: string, start: number, end: number): { open: boolean; close: boolean } {
  const ch = text[start]!
  const before = start > 0 ? text[start - 1] : undefined
  const after = end < text.length ? text[end] : undefined
  const left = !isWs(after) && (!isPunct(after) || isWs(before) || isPunct(before))
  const right = !isWs(before) && (!isPunct(before) || isWs(after) || isPunct(after))
  if (ch === '_') {
    return { open: left && (!right || isPunct(before)), close: right && (!left || isPunct(after)) }
  }
  return { open: left, close: right }
}

/** text[i] から始まる同じ文字の並びの長さ。 */
export function runLength(text: string, i: number): number {
  const ch = text[i]
  let j = i
  while (text[j] === ch) j++
  return j - i
}

/**
 * i にあるバッククォートの並びに対応する閉じを探す。見つかれば閉じの直後の位置。
 * コードスパンの中は他の記法として読まないので、強調や括弧の対応を探すときに飛ばすのに使う。
 */
export function codeSpanEnd(text: string, i: number): number {
  const n = runLength(text, i)
  let j = i + n
  while (j < text.length) {
    const k = text.indexOf('`', j)
    if (k === -1) return -1
    const m = runLength(text, k)
    if (m === n) return k + m
    j = k + m
  }
  return -1
}

/**
 * '[' の位置から、対応する ']' の位置を探す（入れ子・エスケープ・コードスパンを考える）。
 *
 * memo は 1 つの text について、走査の途中で通った '[' の答えを覚えておくもの（parseInline が 1 回の走査ごとに作る）。
 * 閉じの無い `[[[[…` で '[' ごとに末尾まで読み直すと長さの 2 乗になる。通る位置の並びは途中から同じになる
 * （エスケープとコードスパンの飛ばしかたは位置だけで決まる）ので、1 回の走査で通った '[' の答えはどれもそのまま使える。
 */
export function matchBracket(text: string, open: number, memo?: Map<number, number>): number {
  const known = memo?.get(open)
  if (known !== undefined) return known
  if (text[open] !== '[') return matchBracketPlain(text, open)
  const stack: number[] = []
  for (let j = open; j < text.length; j++) {
    const c = text[j]
    if (c === '\\') {
      j++
      continue
    }
    if (c === '`') {
      const end = codeSpanEnd(text, j)
      if (end !== -1) {
        j = end - 1
        continue
      }
      j += runLength(text, j) - 1
      continue
    }
    if (c === '[') stack.push(j)
    else if (c === ']') {
      const start = stack.pop()!
      memo?.set(start, j)
      if (stack.length === 0) return j
    }
  }
  for (const start of stack) memo?.set(start, -1)
  return -1
}

/** '[' 以外から始めたときの元の数えかた（深さが負になっても走査を続ける）。 */
function matchBracketPlain(text: string, open: number): number {
  let depth = 0
  for (let j = open; j < text.length; j++) {
    const c = text[j]
    if (c === '\\') {
      j++
      continue
    }
    if (c === '`') {
      const end = codeSpanEnd(text, j)
      if (end !== -1) {
        j = end - 1
        continue
      }
      j += runLength(text, j) - 1
      continue
    }
    if (c === '[') depth++
    else if (c === ']') {
      depth--
      if (depth === 0) return j
    }
  }
  return -1
}

/**
 * 宛先の括弧の深さの上限。DEST は宛先の中の括弧を 1 段しか許さないので、これより深いものはどのみちリンクにならない。
 * 上限が無いと、閉じの無い `[x](` の繰り返しで開始位置ごとに末尾まで読み直し、長さの 2 乗になる（cmark も 32 で切る）。
 */
const PAREN_DEPTH_MAX = 32

/** '(' の直後から、対応する ')' の位置を探す（入れ子の括弧と title の引用符を考える）。 */
export function matchParen(text: string, start: number): number {
  let depth = 0
  let quote: string | null = null
  let angle = false
  // ここまで空白だけか（`<` を宛先の始まりとみなす条件）。毎回 slice して確かめると、`<` の多い行で 2 乗になる
  let blank = true
  for (let j = start; j < text.length; j++) {
    const c = text[j]!
    if (c === '\\') {
      blank = false
      j++
      continue
    }
    if (quote) {
      if (c === quote) quote = null
      continue
    }
    if (angle) {
      if (c === '>') angle = false
      // `<…>` の宛先は、改行とエスケープしない `<` を含まない（CommonMark）。ここで切らないと `[x](<` の繰り返しで 2 乗になる
      else if (c === '\n' || c === '<') return -1
      continue
    }
    if (c === '<' && blank) {
      angle = true
      blank = false
      continue
    }
    if (!WHITESPACE.test(c)) blank = false
    if ((c === '"' || c === "'") && j > start && WHITESPACE.test(text[j - 1]!)) {
      quote = c
      continue
    }
    if (c === '(') {
      depth++
      if (depth > PAREN_DEPTH_MAX) return -1
    } else if (c === ')') {
      if (depth === 0) return j
      depth--
    }
  }
  return -1
}

const DEST =
  /^(?:<([^<>\n]*)>|((?:[^\s\\()]|\\.|\((?:[^\s\\()]|\\.)*\))+))(?:[ \t\n]+("(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|\((?:[^()\\]|\\[\s\S])*\)))?$/

/** リンクの括弧の中身（`url "title"`）を読む。読めなければ null。 */
export function parseDestination(raw: string): { href: string; title?: string; angle: boolean } | null {
  // 前後の [ \t\n] を線形に落としてから当てる（先頭・末尾の空白量指定子の重複によるバックトラックを防ぐ）
  let start = 0
  let end = raw.length
  while (start < end && (raw[start] === ' ' || raw[start] === '\t' || raw[start] === '\n')) start++
  while (end > start && (raw[end - 1] === ' ' || raw[end - 1] === '\t' || raw[end - 1] === '\n')) end--
  if (start === end) return { href: '', angle: false }
  const m = raw.slice(start, end).match(DEST)
  if (!m) return null
  const angle = m[1] !== undefined
  const href = unescapeMarkdown(angle ? m[1]! : (m[2] ?? ''))
  if (m[3] === undefined) return { href, angle }
  return { href, title: unescapeMarkdown(m[3].slice(1, -1)), angle }
}

/** 宛先を書く（括弧の中身）。 */
export function formatDestination(href: string, title?: string): string {
  const needsAngle = href === '' || /[\s<>]/.test(href) || !balancedParens(href)
  const dest = needsAngle ? `<${href.replace(/[<>]/g, (c) => `\\${c}`)}>` : href
  if (title === undefined) return dest
  return `${dest} "${title.replace(/(["\\])/g, '\\$1')}"`
}

function balancedParens(s: string): boolean {
  let d = 0
  for (const c of s) {
    if (c === '(') d++
    else if (c === ')' && --d < 0) return false
  }
  return d === 0
}

/** 宛先を「#より前」と「#から後」に分ける（vellum の to / anchor と同じ分けかた）。 */
export function splitAnchor(href: string): { to: string; anchor?: string } {
  const k = href.indexOf('#')
  return k === -1 ? { to: href } : { to: href.slice(0, k), anchor: href.slice(k) }
}

export const isExternalHref = (href: string): boolean => /^[a-z][a-z0-9+.-]*:/i.test(href)
