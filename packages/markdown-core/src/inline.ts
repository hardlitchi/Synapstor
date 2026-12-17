/**
 * =============================================================================
 * 段の中の記法（インライン）の読み書き
 * =============================================================================
 * vellum の parseInline() は記法をまとめた 1 本の正規表現で拾っていた。速くて読みやすいが、
 * 入れ子（`**太字の *斜体* **`）・`_斜体_`・エスケープ・参照リンク・自動リンク・
 * 段落内の改行を扱えなかった。ここでは 1 文字ずつ進む走査に置き換えている。
 *
 * 往復の原則: 記法として読めなかった文字は TextPart に原文のまま残す。
 * 記法として読んだものは、書きかた（区切り記号・括弧の中の原文）を覚えておく。
 * こうしておけば、読んで書き戻した結果がもとの文字列と一致する。
 */
import {
  ASCII_PUNCT,
  BARE_URL,
  EMAIL_AUTOLINK,
  EMPTY_CONTEXT,
  ENTITY,
  HTML_ELEMENT_TAG,
  MATH_DOLLAR,
  MATH_TICK,
  URI_AUTOLINK,
  WHITESPACE,
  WIKILINK,
  codeSpanEnd,
  flanking,
  formatDestination,
  isExternalHref,
  matchBracket,
  matchParen,
  normalizeLabel,
  parseDestination,
  runLength,
  splitAnchor,
} from './scan.js'
import type {
  BadgePartItem,
  InlineContext,
  InlinePart,
  LinkKind,
  LinkPart,
  LinkReference,
} from './types.js'
import {
  isBadgePart,
  isBreakPart,
  isEmphasisPart,
  isEntityPart,
  isEscapePart,
  isFootnoteRefPart,
  isHtmlPart,
  isImagePart,
  isLinkPart,
  isMathPart,
} from './types.js'

/** LinkPart を組み立てる（宛先を to / anchor に分け、スキーム付きなら isExternal を立てる）。 */
function makeLink(
  label: string,
  href: string,
  kind: LinkKind,
  extra: Partial<LinkPart> = {},
): LinkPart {
  const split = kind === 'autolink' || kind === 'bare' ? { to: href } : splitAnchor(href)
  const link: LinkPart = { label, to: split.to, kind, ...extra }
  if (split.anchor !== undefined) link.anchor = split.anchor
  if (isExternalHref(href) || kind === 'bare') link.isExternal = true
  return link
}

/** vellum の !badge の属性を読む（パイプ区切りと key=value の両方）。 */
function parseBadge(rawText: string, attrStr: string): BadgePartItem {
  const badge: BadgePartItem = { text: rawText.trim() }
  if (rawText.includes('|')) {
    const ps = rawText.split('|').map((s) => s.trim())
    badge.text = ps[0] ?? ''
    if (ps[1]) badge.color = ps[1]
    if (ps[2]) badge.style = ps[2]
    if (ps[3]) badge.size = ps[3]
  }
  // 属性は線形走査で読む（`([a-zA-Z0-9_-]+)=` の正規表現は `=` の無い長い `-` 列で 2 乗になるため）
  let pos = 0
  while (pos < attrStr.length) {
    while (pos < attrStr.length && !/[a-zA-Z0-9_-]/.test(attrStr[pos]!)) pos++
    const keyStart = pos
    while (pos < attrStr.length && /[a-zA-Z0-9_-]/.test(attrStr[pos]!)) pos++
    if (pos === keyStart || attrStr[pos] !== '=') continue
    const key = attrStr.slice(keyStart, pos).toLowerCase()
    pos++
    let val = ''
    const quote = attrStr[pos]
    if (quote === '"' || quote === "'") {
      const close = attrStr.indexOf(quote, pos + 1)
      if (close === -1) break
      val = attrStr.slice(pos + 1, close)
      pos = close + 1
    } else {
      const valStart = pos
      while (pos < attrStr.length && !WHITESPACE.test(attrStr[pos]!)) pos++
      if (pos === valStart) continue
      val = attrStr.slice(valStart, pos)
    }
    if (key === 'color' || key === 'style' || key === 'size' || key === 'icon' || key === 'link') badge[key] = val
  }
  return badge
}

interface ScanOptions {
  /** リンクのラベルの中（裸の URL を拾わない。リンクの中にリンクは作れないため）。 */
  inLink?: boolean
}

/**
 * 1 段ぶんの文字列（段落なら改行を含む）を InlinePart の並びにする。
 *
 * @param text 段の中身。段落の 2 行目以降の行頭の空白も含めて渡す（改行の原文として覚えるため）
 * @param ctx  参照リンクと脚注の定義。定義のない `[a][b]` `[^1]` は記法として読まない（CommonMark / GFM と同じ）
 */
export function parseInline(text: string, ctx: InlineContext = EMPTY_CONTEXT, opts: ScanOptions = {}): InlinePart[] {
  const out: InlinePart[] = []
  let textStart = 0
  let i = 0

  const flush = (end: number): void => {
    if (end > textStart) out.push({ text: text.slice(textStart, end) })
  }
  const emit = (part: InlinePart, start: number, end: number): void => {
    flush(start)
    out.push(part)
    i = end
    textStart = end
  }
  const sticky = (re: RegExp, at: number): RegExpExecArray | null => {
    re.lastIndex = at
    return re.exec(text)
  }
  // 括弧の対応の答え（matchBracket の memo）と、脚注の閉じ `]` の探した結果。どちらも閉じの無い `[[[…` / `[^[^…` で
  // '[' ごとに末尾まで探し直して長さの 2 乗にならないように、この走査の間だけ覚える
  const brackets = new Map<number, number>()
  let footnoteClose = { from: Infinity, at: -1 }
  const closeOf = (from: number): number => {
    // 前に from0 から探して at を得ていれば、from0 <= from <= at（または at が -1）の答えは同じ
    if (from >= footnoteClose.from && (footnoteClose.at === -1 || from <= footnoteClose.at)) return footnoteClose.at
    const at = text.indexOf(']', from)
    footnoteClose = { from, at }
    return at
  }
  // HTML コメントの閉じ `-->`・改行・バッジ属性の閉じ `}` も同じ 1 変数キャッシュで線形に抑える
  let commentClose = { from: Infinity, at: -1 }
  const commentEndOf = (from: number): number => {
    if (from >= commentClose.from && (commentClose.at === -1 || from <= commentClose.at)) return commentClose.at
    const at = text.indexOf('-->', from)
    commentClose = { from, at }
    return at
  }
  let nextNl = { from: Infinity, at: -1 }
  const newlineOf = (from: number): number => {
    if (from >= nextNl.from && (nextNl.at === -1 || from <= nextNl.at)) return nextNl.at
    const at = text.indexOf('\n', from)
    nextNl = { from, at }
    return at
  }
  let braceClose = { from: Infinity, at: -1 }
  const braceEndOf = (from: number): number => {
    if (from >= braceClose.from && (braceClose.at === -1 || from <= braceClose.at)) return braceClose.at
    const at = text.indexOf('}', from)
    braceClose = { from, at }
    return at
  }

  while (i < text.length) {
    const c = text[i]!

    if (c === '\\') {
      const next = text[i + 1]
      if (next === '\n') {
        // 行末のバックスラッシュは強制改行。次の行の行頭の空白までを改行の原文に含める
        let end = i + 2
        while (text[end] === ' ' || text[end] === '\t') end++
        emit({ br: 'hard', raw: text.slice(i, end) }, i, end)
        continue
      }
      if (next !== undefined && ASCII_PUNCT.test(next)) {
        emit({ escaped: next }, i, i + 2)
        continue
      }
      i++
      continue
    }

    if (c === '\n') {
      // 改行の手前の空白は改行の一部。2 つ以上の半角空白なら強制改行（CommonMark）
      let ws = i
      while (ws > textStart && (text[ws - 1] === ' ' || text[ws - 1] === '\t')) ws--
      let end = i + 1
      while (text[end] === ' ' || text[end] === '\t') end++
      const trailing = text.slice(ws, i)
      flush(ws)
      out.push({ br: / {2,}$/.test(trailing) ? 'hard' : 'soft', raw: text.slice(ws, end) })
      i = end
      textStart = end
      continue
    }

    if (c === '`') {
      const end = codeSpanEnd(text, i)
      if (end !== -1) {
        const n = runLength(text, i)
        const part: InlinePart = n === 1 ? { text: text.slice(i + n, end - n), code: true } : { text: text.slice(i + n, end - n), code: true, ticks: n }
        emit(part, i, end)
      } else {
        i += runLength(text, i)
      }
      continue
    }

    if (c === '$') {
      const tick = sticky(MATH_TICK, i)
      if (tick) {
        emit({ math: tick[1]!, ticked: true }, i, i + tick[0].length)
        continue
      }
      const dollar = sticky(MATH_DOLLAR, i)
      if (dollar) {
        emit({ math: dollar[1]! }, i, i + dollar[0].length)
        continue
      }
      i++
      continue
    }

    if (c === '<') {
      const auto = sticky(URI_AUTOLINK, i)
      if (auto && !opts.inLink) {
        emit(makeLink(auto[1]!, auto[1]!, 'autolink'), i, i + auto[0].length)
        continue
      }
      const mail = sticky(EMAIL_AUTOLINK, i)
      if (mail && !opts.inLink) {
        emit(makeLink(mail[1]!, mail[1]!, 'autolink'), i, i + mail[0].length)
        continue
      }
      if (text.startsWith('<!--', i)) {
        const end = commentEndOf(i + 4)
        if (end !== -1) {
          emit({ html: text.slice(i, end + 3) }, i, end + 3)
          continue
        }
      } else {
        const tag = sticky(HTML_ELEMENT_TAG, i)
        if (tag) {
          emit({ html: tag[0] }, i, i + tag[0].length)
          continue
        }
      }
      i++
      continue
    }

    if (c === '&') {
      const ent = sticky(ENTITY, i)
      if (ent) {
        emit({ entity: ent[0] }, i, i + ent[0].length)
        continue
      }
      i++
      continue
    }

    if (c === '!') {
      if (text.startsWith('!badge[', i)) {
        const contentStart = i + 7
        const close = closeOf(contentStart)
        const nl = newlineOf(contentStart)
        if (close > contentStart && (nl === -1 || close < nl)) {
          let end = close + 1
          let attrStr = ''
          if (text[end] === '{') {
            const brace = braceEndOf(end + 1)
            const attrNl = newlineOf(end + 1)
            if (brace > end + 1 && (attrNl === -1 || brace < attrNl)) {
              attrStr = text.slice(end + 1, brace)
              end = brace + 1
            }
          }
          emit({ badge: parseBadge(text.slice(contentStart, close), attrStr), raw: text.slice(i, end) }, i, end)
          continue
        }
      }
      if (text[i + 1] === '[') {
        const link = parseLinkAt(text, i + 1, ctx, brackets)
        if (link) {
          const { href, title, kind, ref, destRaw, labelRaw } = link
          const image: { alt: string; src: string; title?: string; kind?: 'inline' | 'full' | 'collapsed' | 'shortcut'; ref?: string; destRaw?: string } = {
            alt: labelRaw,
            src: href,
            kind: kind as 'inline' | 'full' | 'collapsed' | 'shortcut',
          }
          if (title !== undefined) image.title = title
          if (ref !== undefined) image.ref = ref
          if (destRaw !== undefined) image.destRaw = destRaw
          emit({ image }, i, link.end)
          continue
        }
      }
      i++
      continue
    }

    if (c === '[') {
      const wiki = sticky(WIKILINK, i)
      if (wiki) {
        const target = wiki[1]!.trim()
        const label = wiki[2] !== undefined ? wiki[2].trim() : target
        const split = splitAnchor(target)
        const link: LinkPart = { label, to: split.to, isWiki: true, wikiTarget: target, kind: 'wiki' }
        if (split.anchor !== undefined) link.anchor = split.anchor
        emit(link, i, i + wiki[0].length)
        continue
      }
      if (text[i + 1] === '^') {
        const close = closeOf(i)
        const label = close === -1 ? '' : text.slice(i + 2, close)
        if (label && !/[\s\]]/.test(label) && ctx.footnotes.has(normalizeLabel(label))) {
          emit({ footnote: label }, i, close + 1)
          continue
        }
      }
      const link = parseLinkAt(text, i, ctx, brackets)
      if (link) {
        const extra: Partial<LinkPart> = {}
        if (link.title !== undefined) extra.title = link.title
        if (link.ref !== undefined) extra.ref = link.ref
        if (link.destRaw !== undefined) extra.destRaw = link.destRaw
        const children = parseInline(link.labelRaw, ctx, { inLink: true })
        // ラベルが装飾なしの文字だけなら children は持たない（vellum の LinkPart と同じ形にするため）
        if (!(children.length === 1 && 'text' in children[0]! && !('code' in children[0]!))) extra.children = children
        emit(makeLink(partsToText(children), link.href, link.kind, extra), i, link.end)
        continue
      }
      i++
      continue
    }

    if (c === '*' || c === '_' || c === '~') {
      const n = runLength(text, i)
      const emph = parseEmphasisAt(text, i, n, ctx, opts)
      if (emph) {
        emit(emph.part, i, emph.end)
        continue
      }
      i += n
      continue
    }

    if (!opts.inLink && (c === 'h' || c === 'H' || c === 'w' || c === 'W' || c === 's' || c === 'S')) {
      const prev = i > 0 ? text[i - 1] : undefined
      // GFM は空白・行頭・*_~( の直後だけ。和文では「、」の直後に URL を書くことが多いので全角記号の直後も許す
      if (prev === undefined || WHITESPACE.test(prev) || '*_~('.includes(prev) || /[\u3000-\u303f\uff00-\uffef]/.test(prev)) {
        const m = sticky(BARE_URL, i)
        if (m) {
          const url = trimBareUrl(m[0])
          if (/^(?:https?:\/\/|synapstor:\/\/)[^\s]/i.test(url) || /^www\.[a-z0-9_-]+\.[a-z0-9_-]/i.test(url)) {
            emit(makeLink(url, url, 'bare'), i, i + url.length)
            continue
          }
        }
      }
    }

    i++
  }

  flush(text.length)
  return out.length > 0 ? out : [{ text: '' }]
}

const BARE_URL_TRAILING = '?!.,:*_~\'"'

/** 裸の URL の末尾から、文の句読点と対応しない閉じ括弧を外す（GFM の規則）。 */
function trimBareUrl(url: string): string {
  let u = url
  for (;;) {
    const before = u
    let end = u.length
    while (end > 0 && BARE_URL_TRAILING.includes(u[end - 1]!)) end--
    u = end === u.length ? u : u.slice(0, end)
    u = u.replace(/&[a-zA-Z0-9]+;$/, '')
    if (u.endsWith(')')) {
      const open = (u.match(/\(/g) ?? []).length
      const close = (u.match(/\)/g) ?? []).length
      if (close > open) u = u.slice(0, -1)
    }
    if (u === before) return u
  }
}

interface ParsedLink {
  labelRaw: string
  href: string
  title?: string
  kind: 'inline' | 'full' | 'collapsed' | 'shortcut'
  ref?: string
  destRaw?: string
  end: number
}

/** '[' の位置からリンク（インライン・参照）を読む。読めなければ null。 */
function parseLinkAt(text: string, open: number, ctx: InlineContext, brackets?: Map<number, number>): ParsedLink | null {
  const close = matchBracket(text, open, brackets)
  if (close === -1) return null
  const labelRaw = text.slice(open + 1, close)

  if (text[close + 1] === '(') {
    const end = matchParen(text, close + 2)
    if (end !== -1) {
      const destRaw = text.slice(close + 2, end)
      const dest = parseDestination(destRaw)
      if (dest) {
        const link: ParsedLink = { labelRaw, href: dest.href, kind: 'inline', destRaw, end: end + 1 }
        if (dest.title !== undefined) link.title = dest.title
        return link
      }
    }
  }

  const lookup = (label: string): LinkReference | undefined => ctx.refs.get(normalizeLabel(label))

  if (text[close + 1] === '[') {
    const refClose = text.indexOf(']', close + 2)
    if (refClose !== -1) {
      const refLabel = text.slice(close + 2, refClose)
      if (!refLabel.includes('[')) {
        const key = refLabel.trim() === '' ? labelRaw : refLabel
        const def = lookup(key)
        if (def) {
          const link: ParsedLink = {
            labelRaw,
            href: def.href,
            kind: refLabel.trim() === '' ? 'collapsed' : 'full',
            ref: refLabel.trim() === '' ? labelRaw : refLabel,
            end: refClose + 1,
          }
          if (def.title !== undefined) link.title = def.title
          return link
        }
      }
    }
  }

  // [label] だけの書きかた。タスクリストの [x] などを巻き込まないよう、定義があるときだけ
  if (labelRaw.trim() !== '') {
    const def = lookup(labelRaw)
    if (def) {
      const link: ParsedLink = { labelRaw, href: def.href, kind: 'shortcut', ref: labelRaw, end: close + 1 }
      if (def.title !== undefined) link.title = def.title
      return link
    }
  }
  return null
}

/**
 * 強調（`*` `_` `**` `__` `~~` `~`）を読む。
 * CommonMark の区切り記号のスタック処理は使わず、「同じ文字・同じ長さの閉じ」を前から探す。
 * 合わないもの（`***a** b*` など）は記法にせず原文の文字として残すので、往復は崩れない。
 */
function parseEmphasisAt(
  text: string,
  i: number,
  n: number,
  ctx: InlineContext,
  opts: ScanOptions,
): { part: InlinePart; end: number } | null {
  const ch = text[i]!
  if (ch === '~' ? n > 2 : n > 3) return null
  if (!flanking(text, i, i + n).open) return null

  for (let j = i + n; j < text.length; j++) {
    const c = text[j]
    if (c === '\\') {
      j++
      continue
    }
    if (c === '`') {
      const end = codeSpanEnd(text, j)
      if (end !== -1) j = end - 1
      else j += runLength(text, j) - 1
      continue
    }
    if (c === '\n' && text[j + 1] === '\n') return null
    if (c !== ch) continue
    const m = runLength(text, j)
    if (m === n && j > i + n && flanking(text, j, j + m).close) {
      const inner = parseInline(text.slice(i + n, j), ctx, opts)
      const end = j + m
      if (ch === '~') return { part: { mark: 'del', delim: ch.repeat(n), children: inner }, end }
      if (n === 1) return { part: { mark: 'em', delim: ch, children: inner }, end }
      if (n === 2) return { part: { mark: 'strong', delim: ch + ch, children: inner }, end }
      return { part: { mark: 'strong', delim: ch + ch, children: [{ mark: 'em', delim: ch, children: inner }] }, end }
    }
    j += m - 1
  }
  return null
}

export { EMPTY_CONTEXT, normalizeLabel, unescapeMarkdown, parseDestination, formatDestination } from './scan.js'

/* ---------------------------------------------------------------------------
 * InlinePart → 文字列
 * ------------------------------------------------------------------------- */

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  copy: '©',
  reg: '®',
  trade: '™',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  laquo: '«',
  raquo: '»',
  times: '×',
  divide: '÷',
  middot: '·',
}

/** 文字参照を文字に戻す。知らない名前の参照は原文のまま返す。 */
export function decodeEntity(entity: string): string {
  const body = entity.slice(1, -1)
  if (body.startsWith('#')) {
    const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
    if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '\ufffd'
    return String.fromCodePoint(code)
  }
  return NAMED_ENTITIES[body] ?? entity
}

/** コードスパンの中身を表示用にする（両端に空白が 1 つずつあれば外す。CommonMark）。 */
export function codeSpanText(raw: string): string {
  const s = raw.replace(/\n/g, ' ')
  if (s.length >= 2 && s.startsWith(' ') && s.endsWith(' ') && s.trim() !== '') return s.slice(1, -1)
  return s
}

/**
 * parts を装飾なしの文字列にする。生の HTML は読みものの中身ではないので落とす（vellum と同じ）。
 * @param breaks 段落内の改行を空白にするか改行にするか（見出し・目次は空白、検索用の本文は改行）
 */
export function partsToText(parts: InlinePart[] | undefined, breaks: 'space' | 'newline' = 'space'): string {
  return (parts ?? [])
    .map((p): string => {
      if (isBreakPart(p)) return breaks === 'newline' ? '\n' : ' '
      if (isLinkPart(p)) return p.children ? partsToText(p.children, breaks) : p.label
      if (isEmphasisPart(p)) return partsToText(p.children, breaks)
      if (isImagePart(p)) return partsToText(parseInline(p.image.alt), breaks)
      if (isHtmlPart(p)) return ''
      if (isEntityPart(p)) return decodeEntity(p.entity)
      if (isBadgePart(p)) return p.badge.text
      if (isMathPart(p)) return p.math
      if (isEscapePart(p)) return p.escaped
      if (isFootnoteRefPart(p)) return ''
      if (p.code) return codeSpanText(p.text)
      return p.text
    })
    .join('')
}

/** コードスパンを囲むバッククォートの数。中身に「ちょうど同じ長さ」の並びが無い最小の数（CommonMark）。 */
function ticksFor(code: string): number {
  const runs = new Set((code.match(/`+/g) ?? []).map((m) => m.length))
  let n = 1
  while (runs.has(n)) n++
  return n
}

/** リンク・画像の括弧の中身。原文が今の宛先と同じなら原文を使う（空白や引用符の流儀を保つため）。 */
function destinationFor(href: string, title: string | undefined, destRaw: string | undefined): string {
  if (destRaw !== undefined) {
    const parsed = parseDestination(destRaw)
    if (parsed && parsed.href === href && parsed.title === title) return destRaw
  }
  return formatDestination(href, title)
}

function badgeMarkdown(b: BadgePartItem): string {
  const attrs: string[] = []
  if (b.color) attrs.push(`color=${b.color}`)
  if (b.style) attrs.push(`style=${b.style}`)
  if (b.size) attrs.push(`size=${b.size}`)
  if (b.icon) attrs.push(`icon=${b.icon}`)
  if (b.link) attrs.push(`link=${b.link}`)
  return attrs.length > 0 ? `!badge[${b.text}]{${attrs.join(' ')}}` : `!badge[${b.text}]`
}

/** parts を Markdown に戻す（parseInline の逆）。 */
export function serializeInline(parts: InlinePart[] | undefined): string {
  return (parts ?? [])
    .map((p): string => {
      if (isBreakPart(p)) return p.raw ?? (p.br === 'hard' ? '\\\n' : '\n')
      if (isEscapePart(p)) return `\\${p.escaped}`
      if (isHtmlPart(p)) return p.html
      if (isEntityPart(p)) return p.entity
      if (isFootnoteRefPart(p)) return `[^${p.footnote}]`
      if (isMathPart(p)) return p.ticked ? `$\`${p.math}\`$` : `$${p.math}$`
      if (isBadgePart(p)) {
        if (p.raw !== undefined) {
          const again = parseInline(p.raw)[0]
          if (again && isBadgePart(again) && JSON.stringify(again.badge) === JSON.stringify(p.badge)) return p.raw
        }
        return badgeMarkdown(p.badge)
      }
      if (isEmphasisPart(p)) {
        const delim = p.delim ?? (p.mark === 'em' ? '*' : p.mark === 'strong' ? '**' : '~~')
        return `${delim}${serializeInline(p.children)}${delim}`
      }
      if (isImagePart(p)) {
        const img = p.image
        if (img.kind === 'full') return `![${img.alt}][${img.ref ?? img.alt}]`
        if (img.kind === 'collapsed') return `![${img.alt}][]`
        if (img.kind === 'shortcut') return `![${img.alt}]`
        return `![${img.alt}](${destinationFor(img.src, img.title, img.destRaw)})`
      }
      if (isLinkPart(p)) {
        const href = p.to + (p.anchor ?? '')
        const label = p.children ? serializeInline(p.children) : p.label
        switch (p.kind ?? (p.isWiki ? 'wiki' : 'inline')) {
          case 'wiki': {
            const target = p.wikiTarget ?? href
            return p.label === target ? `[[${target}]]` : `[[${target}|${p.label}]]`
          }
          case 'autolink':
            return `<${href}>`
          case 'bare':
            return href
          case 'full':
            return `[${label}][${p.ref ?? p.label}]`
          case 'collapsed':
            return `[${label}][]`
          case 'shortcut':
            return `[${label}]`
          default:
            return `[${label}](${destinationFor(href, p.title, p.destRaw)})`
        }
      }
      if (p.code) {
        const n = p.ticks ?? ticksFor(p.text)
        return '`'.repeat(n) + p.text + '`'.repeat(n)
      }
      return p.text
    })
    .join('')
}
