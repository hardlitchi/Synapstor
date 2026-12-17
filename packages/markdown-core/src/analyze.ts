/**
 * =============================================================================
 * 本文の分析（目次・節・リンク・コード・検索用の文字列・畳み込み）
 * =============================================================================
 * エージェントに長い文書を段階的に読ませるため（decisions §12: outline → 節 → max_chars）と、
 * 索引（relations・FTS）を本文から作るための関数。どれも本文の文字列を受け取る
 * （front matter は先に splitFrontmatter で外しておく）。packages/core の MarkdownAnalyzer
 * （outline / section / extractLinks）はこの名前と形に合わせている。
 *
 * 節の範囲は「その見出しの行から、同じかより浅いレベルの次の見出しの手前まで」。
 * 引用・箇条書きの中の見出しは節の区切りにしない（中で切ると引用が壊れるため）が、
 * アンカーの番号（-1, -2）は文書の順に全見出しで数える（GitHub の表示と一致させるため）。
 */
import { collectDefinitions, parseBlockLines } from './block.js'
import { getFence, type FenceIssue } from './fences.js'
import { decodeEntity, parseInline, partsToText } from './inline.js'
import { Slugger } from './slug.js'
import type { Block, InlineContext, InlinePart } from './types.js'
import { isEmphasisPart, isImagePart, isLinkPart, isMathPart } from './types.js'

export interface ParsedBody {
  blocks: Block[]
  tail: number
  ctx: InlineContext
}

/** 本文を段に分ける（front matter は含めない）。 */
export function parseBody(body: string): ParsedBody {
  const lines = body.replace(/\r\n?/g, '\n').split('\n')
  const ctx = collectDefinitions(lines)
  const { blocks, tail } = parseBlockLines(lines, ctx)
  return { blocks, tail, ctx }
}

/** 段を文書の順にたどる（子の段も）。 */
export function walkBlocks(blocks: Block[], fn: (b: Block, top: boolean) => void, top = true): void {
  for (const b of blocks) {
    fn(b, top)
    if (b.children) walkBlocks(b.children, fn, false)
  }
}

/** 見出しの段 → アンカー。文書の順に GitHub と同じ規則で払い出す。 */
export function headingAnchors(blocks: Block[]): Map<Block, string> {
  const slugger = new Slugger()
  const map = new Map<Block, string>()
  walkBlocks(blocks, (b) => {
    if (b.type === 'h') map.set(b, slugger.slug(partsToText(b.parts).trim() || (b.text ?? '')))
  })
  return map
}

export interface OutlineItem {
  /** 見出しのレベル（1〜6）。 */
  level: number
  /** level と同じ。packages/shared の OutlineEntry（depth）にそのまま渡せるように持つ。 */
  depth: number
  text: string
  anchor: string
  /** 節（見出しの行から次の同格以上の見出しの手前まで）の文字数。段階読みの目安。 */
  chars: number
  /** 見出しの行（1 始まり、本文の先頭から）。 */
  line: number
}

interface SectionRange {
  item: OutlineItem
  /** 見出しの行（0 始まり）と、節の終わり（含まない）。 */
  start: number
  end: number
  headingEnd: number
}

function sectionRanges(body: string): { lines: string[]; ranges: SectionRange[] } {
  const normalized = body.replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  const { blocks } = parseBody(normalized)
  const anchors = headingAnchors(blocks)
  const heads = blocks.filter((b) => b.type === 'h')
  const ranges = heads.map((h, k): SectionRange => {
    const level = h.level ?? 2
    let end = lines.length
    for (let n = k + 1; n < heads.length; n++) {
      if ((heads[n]!.level ?? 2) <= level) {
        end = heads[n]!.line!
        break
      }
    }
    // 本文の最後の改行の後ろの空文字は節に入れない
    if (end === lines.length && lines[end - 1] === '' && end - 1 > h.line!) end--
    const start = h.line!
    const text = partsToText(h.parts).trim()
    const chars = lines.slice(start, end).join('\n').length
    return {
      item: { level, depth: level, text, anchor: anchors.get(h) ?? '', chars, line: start + 1 },
      start,
      end,
      headingEnd: h.endLine ?? start,
    }
  })
  return { lines, ranges }
}

/** 目次（見出しの一覧）。 */
export function outline(body: string): OutlineItem[] {
  return sectionRanges(body).ranges.map((r) => r.item)
}

/** アンカー（`#` は付けても付けなくてもよい）か見出しの文字列で節を探す。 */
function findSection(ranges: SectionRange[], ref: string): SectionRange | undefined {
  const key = ref.trim().replace(/^#/, '')
  return (
    ranges.find((r) => r.item.anchor === key) ??
    ranges.find((r) => r.item.text === ref.trim()) ??
    ranges.find((r) => r.item.text.toLowerCase() === ref.trim().toLowerCase())
  )
}

export interface SectionLocation {
  anchor: string
  text: string
  depth: number
  /** 見出しの行の先頭（UTF-16 の文字位置。JS の string index）。 */
  start: number
  /** 見出しの行（setext なら下線の行）の直後。ここから end までが節の中身。 */
  contentStart: number
  /** 次の同格以上の見出しの先頭。最後の節なら本文の終わり。 */
  end: number
}

/**
 * 節の位置を文字位置で返す。見つからなければ null。
 * packages/core は fetch_node の節の切り出しを `body.slice(start, end)` で済ませるので、
 * 行番号ではなく文字位置が要る（行から位置を数え直す処理を使う側に散らさないため、ここで出す）。
 */
export function locateSection(body: string, ref: string): SectionLocation | null {
  const { lines, ranges } = sectionRanges(body)
  const r = findSection(ranges, ref)
  if (!r) return null
  // 各行の先頭位置。改行は LF 1 文字（sectionRanges が CRLF を LF にそろえている）
  const offsetOf = (line: number): number => {
    let pos = 0
    for (let k = 0; k < line && k < lines.length; k++) pos += lines[k]!.length + 1
    return pos
  }
  const total = lines.join('\n').length
  return {
    anchor: r.item.anchor,
    text: r.item.text,
    depth: r.item.depth,
    start: offsetOf(r.start),
    contentStart: Math.min(total, offsetOf(r.headingEnd + 1)),
    end: Math.min(total, offsetOf(r.end)),
  }
}

/** 節の中身（見出しの行を含む）。見つからなければ null。末尾の空行は落とす。 */
export function section(body: string, ref: string): string | null {
  const { lines, ranges } = sectionRanges(body)
  const r = findSection(ranges, ref)
  if (!r) return null
  const slice = lines.slice(r.start, r.end)
  while (slice.length > 1 && slice[slice.length - 1]!.trim() === '') slice.pop()
  return slice.join('\n')
}

/**
 * 節を差し替える。見つからなければ null。
 * content が同じレベルの見出しで始まっていれば見出しごと差し替え、そうでなければ見出しの行は残して
 * その下（小見出しを含む）を差し替える。次の節との間の空行は保つ。
 */
export function replaceSection(body: string, ref: string, content: string): string | null {
  const { lines, ranges } = sectionRanges(body)
  const r = findSection(ranges, ref)
  if (!r) return null

  const contentLines = content.replace(/\r\n?/g, '\n').split('\n')
  while (contentLines.length > 0 && contentLines[0]!.trim() === '') contentLines.shift()
  while (contentLines.length > 0 && contentLines[contentLines.length - 1]!.trim() === '') contentLines.pop()

  const firstBlock = contentLines.length > 0 ? parseBody(contentLines.join('\n')).blocks[0] : undefined
  const replacesHeading = firstBlock?.type === 'h' && firstBlock.line === 0 && firstBlock.level === r.item.level
  const heading = lines.slice(r.start, r.headingEnd + 1)
  const replacement = replacesHeading ? contentLines : contentLines.length > 0 ? [...heading, '', ...contentLines] : heading

  // 節の末尾にあった空行（次の見出しとの区切り）を数えて残す
  let gap = 0
  for (let k = r.end - 1; k > r.headingEnd && lines[k]!.trim() === ''; k--) gap++
  // 後ろに続く節があれば最低 1 行空ける。文書の終わりなら元の空行の数のまま
  const atEnd = lines.slice(r.end).every((l) => l === '')
  const separator = Array<string>(atEnd ? gap : Math.max(1, gap)).fill('')
  return [...lines.slice(0, r.start), ...replacement, ...separator, ...lines.slice(r.end)].join('\n')
}

/* ---------------------------------------------------------------------------
 * リンク
 * ------------------------------------------------------------------------- */

export interface ExtractedLink {
  href: string
  kind: 'wikilink' | 'md' | 'node-ref'
  text: string
  /** node-ref のときのノード ID。 */
  id?: string
  /** 書かれている行（1 始まり）。 */
  line?: number
}

const NODE_REF = /^synapstor:\/\/node\/([^/?#\s]+)/

/** 段の中の文中要素をすべてたどる（表のセルは読み直す）。 */
function walkParts(blocks: Block[], ctx: InlineContext, fn: (p: InlinePart, b: Block) => void): void {
  const visit = (parts: InlinePart[] | undefined, b: Block): void => {
    for (const p of parts ?? []) {
      fn(p, b)
      if (isEmphasisPart(p)) visit(p.children, b)
    }
  }
  walkBlocks(blocks, (b) => {
    visit(b.parts, b)
    if (b.type === 'tbl') for (const row of b.rows ?? []) for (const cell of row) visit(parseInline(cell, ctx), b)
  })
}

/**
 * 本文のリンクを集める（relations と被リンクの索引用）。
 * `[[path]]` は wikilink、`synapstor://node/<id>` は書きかたによらず node-ref、それ以外のリンクは md。
 * 画像は参照ではないので含めない。
 */
export function extractLinks(body: string): ExtractedLink[] {
  const { blocks, ctx } = parseBody(body)
  const out: ExtractedLink[] = []
  walkParts(blocks, ctx, (p, b) => {
    if (!isLinkPart(p)) return
    const href = p.isWiki ? (p.wikiTarget ?? p.to) : p.to + (p.anchor ?? '')
    const node = href.match(NODE_REF)
    const link: ExtractedLink = node
      ? { href, kind: 'node-ref', text: p.label, id: decodeURIComponent(node[1]!) }
      : { href, kind: p.isWiki ? 'wikilink' : 'md', text: p.label }
    if (b.line !== undefined) link.line = b.line + 1
    out.push(link)
  })
  return out
}

export interface ExtractedEmbed {
  /** 書かれたままの宛先（`/shop/architecture`）。 */
  href: string
  /** 宛先のノードのパス（先頭 `/`、末尾の `/` と `.md`・`#…`・`?…` を落としたもの）。 */
  path: string
  alt: string
  /** 書かれている行（1 始まり）。 */
  line?: number
}

/**
 * 本文の中で、画像の記法でほかのノードを指しているもの `![説明](/パス)` を集める（旧 decisions §39 の構成図の埋め込み。
 * 図の埋め込みは §46 で引退し、今は画面がノードへのリンクにする。参照としては数え続ける）。
 * 画像の記法で、宛先がルートからのパス（`/` で始まり、`//` でも `/files/…` の添付でもない）のものだけ。
 * 相対パス（`./x`）は読む場所で指す先が変わるので埋め込みにしない（添付の相対パスを認めないのと同じ）。
 */
export function extractEmbeds(body: string): ExtractedEmbed[] {
  const { blocks, ctx } = parseBody(body)
  const out: ExtractedEmbed[] = []
  walkParts(blocks, ctx, (p, b) => {
    if (!isImagePart(p)) return
    const path = embedPath(p.image.src)
    if (!path) return
    const embed: ExtractedEmbed = { href: p.image.src, path, alt: p.image.alt }
    if (b.line !== undefined) embed.line = b.line + 1
    out.push(embed)
  })
  return out
}

/** 画像の宛先がノードの埋め込みならそのパス。添付・外部・相対・`/api` などは null。 */
export function embedPath(src: string): string | null {
  const raw = String(src ?? '').trim()
  if (!raw.startsWith('/') || raw.startsWith('//')) return null
  if (/^\/(?:files|api|n|p)(?:[/?#]|$)/.test(raw)) return null
  const cut = raw.search(/[?#]/)
  let target = cut === -1 ? raw : raw.slice(0, cut)
  try {
    target = decodeURIComponent(target)
  } catch {
    return null
  }
  const path = `/${trimSlashes(target).replace(/\.md$/i, '')}`
  if (path === '/' || path.split('/').some((seg) => seg === '.' || seg === '..')) return null
  return path
}

/* ---------------------------------------------------------------------------
 * コード・検索用の文字列・畳み込み
 * ------------------------------------------------------------------------- */

export interface CodeBlockInfo {
  /** 言語（数式ブロックは 'math'、字下げコードは ''）。 */
  lang: string
  code: string
  /** 開きの行（1 始まり）。 */
  line: number
}

/** コードブロックと数式ブロックの一覧（記法の検証・mermaid の抽出用）。 */
export function codeBlocks(body: string): CodeBlockInfo[] {
  const out: CodeBlockInfo[] = []
  walkBlocks(parseBody(body).blocks, (b) => {
    if (b.type === 'code') out.push({ lang: b.lang ?? '', code: b.code ?? '', line: (b.line ?? 0) + 1 })
    else if (b.type === 'math') out.push({ lang: 'math', code: b.code ?? '', line: (b.line ?? 0) + 1 })
  })
  return out
}

export interface InlineMathInfo {
  /** TeX の原文（`$` は含まない）。 */
  tex: string
  /** その数式を含む段の開きの行（1 始まり）。段の中の何行目かまでは追わない。 */
  line: number
}

/**
 * 文中の数式（`$…$` / `` $`…`$ ``）の一覧。数式ブロックは codeBlocks が 'math' として返すので、
 * こちらは文中のものだけ。KaTeX の検証（decisions §16）でブロックと文中の両方を見るため。
 */
export function inlineMath(body: string): InlineMathInfo[] {
  const { blocks, ctx } = parseBody(body)
  const out: InlineMathInfo[] = []
  walkParts(blocks, ctx, (p, b) => {
    if (isMathPart(p)) out.push({ tex: p.math, line: (b.line ?? 0) + 1 })
  })
  return out
}

/** registerFence された記法の validate を本文のすべての該当ブロックにかける。 */
export function validateFences(body: string): (FenceIssue & { lang: string; blockLine: number })[] {
  const out: (FenceIssue & { lang: string; blockLine: number })[] = []
  for (const cb of codeBlocks(body)) {
    const handler = getFence(cb.lang)
    if (!handler?.validate) continue
    for (const issue of handler.validate(cb.code)) out.push({ ...issue, lang: cb.lang, blockLine: cb.line })
  }
  return out
}

function trimSlashes(value: string): string {
  let start = 0
  let end = value.length
  while (start < end && value.charCodeAt(start) === 47) start++
  while (end > start && value.charCodeAt(end - 1) === 47) end--
  return start === 0 && end === value.length ? value : value.slice(start, end)
}

/** `<!-- ... -->` を線形走査で空白に置き換える（閉じの無い `<!--` の繰り返しによるバックトラックを避ける）。 */
function stripHtmlComments(html: string): string {
  let out = ''
  let from = 0
  while (from < html.length) {
    const start = html.indexOf('<!--', from)
    if (start === -1) {
      out += html.slice(from)
      break
    }
    const end = html.indexOf('-->', start + 4)
    if (end === -1) {
      out += html.slice(from)
      break
    }
    out += `${html.slice(from, start)} `
    from = end + 3
  }
  return out
}

/** `<script>…</script>` と `<style>…</style>` を線形走査で空白に置き換える。 */
function stripRawElements(html: string): string {
  const lower = html.toLowerCase()
  let out = ''
  let from = 0
  let noScriptClose = false
  let noStyleClose = false
  while (from < html.length) {
    const s1 = noScriptClose ? -1 : lower.indexOf('<script', from)
    const s2 = noStyleClose ? -1 : lower.indexOf('<style', from)
    const start = s1 === -1 ? s2 : s2 === -1 ? s1 : Math.min(s1, s2)
    if (start === -1) {
      out += html.slice(from)
      break
    }
    const isScript = start === s1
    const tag = isScript ? 'script' : 'style'
    const boundary = lower[start + 1 + tag.length]
    if (boundary !== undefined && /[a-z0-9_-]/i.test(boundary)) {
      out += html.slice(from, start + 1)
      from = start + 1
      continue
    }
    const close = lower.indexOf(`</${tag}>`, start + 1 + tag.length)
    if (close === -1) {
      if (isScript) noScriptClose = true
      else noStyleClose = true
      continue
    }
    out += `${html.slice(from, start)} `
    from = close + tag.length + 3
  }
  return out
}

/** `<…>` のタグ区間を線形走査で空白に置き換える（閉じ `>` の無い `<` の繰り返しによるバックトラックを避ける）。 */
function stripHtmlTags(html: string): string {
  let out = ''
  let from = 0
  while (from < html.length) {
    const start = html.indexOf('<', from)
    if (start === -1) {
      out += html.slice(from)
      break
    }
    const end = html.indexOf('>', start + 1)
    if (end === -1) {
      out += html.slice(from)
      break
    }
    out += `${html.slice(from, start)} `
    from = end + 1
  }
  return out
}

/** 生の HTML からタグを外して文字だけにする（検索用。表示には使わない）。 */
function htmlToText(html: string): string {
  return stripHtmlTags(stripRawElements(stripHtmlComments(html)))
    .replace(/&(?:[a-zA-Z][a-zA-Z0-9]{1,31}|#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6});/g, (e) => decodeEntity(e))
    .replace(/[ \t]+/g, ' ')
    .trim()
}

/**
 * 検索索引用の文字列。記法を外し、段ごとに改行で区切る。
 * コードと数式の中身も入れる（エージェントは関数名や式で探すことが多いため）。
 */
export function toPlainText(body: string): string {
  const { blocks, ctx } = parseBody(body)
  const out: string[] = []
  walkBlocks(blocks, (b) => {
    switch (b.type) {
      case 'p':
      case 'h':
      case 'l':
      case 'n':
      case 'fn':
        if (b.parts) out.push(partsToText(b.parts, 'newline').trim())
        break
      case 'tbl':
        for (const row of b.rows ?? []) out.push(row.map((c) => partsToText(parseInline(c, ctx)).trim()).join(' '))
        break
      case 'code':
      case 'math':
        out.push(b.code ?? '')
        break
      case 'html':
        out.push(htmlToText(b.html ?? ''))
        break
      default:
        break
    }
  })
  return out.filter((s) => s !== '').join('\n')
}

export interface CollapseOptions {
  /** この行数を超えるブロックを畳む。既定 20。 */
  maxLines?: number
  /** 畳む言語を絞る（例: ['mermaid', 'math']）。省略時はすべてのコード・数式。 */
  langs?: string[]
  /**
   * 要約を作る関数。渡せば registerFence の summarize より優先する。
   * packages/core は記法をサーバー全体の registry ではなく SynapstorCore ごとの PluginHost に持つので
   * （テストや複数の core が同じプロセスにいても登録が混ざらないように）、ここから問い合わせる。
   */
  summarize?: (lang: string, code: string) => string | undefined
}

/**
 * 大きなコード・数式ブロックを `[mermaid: 42 lines, #anchor]` の 1 行に置き換える。
 * エージェントに本文を渡すときのトークン節約用。#anchor はそのブロックを含む節で、
 * 必要なら fetch_node の sections でその節を取り直せる。トップレベルのブロックだけを畳む
 * （引用や箇条書きの中は字下げを崩さずに置き換えられないため）。
 */
export function collapseBlocks(body: string, opts: CollapseOptions = {}): string {
  const maxLines = opts.maxLines ?? 20
  const langs = opts.langs?.map((l) => l.toLowerCase())
  const normalized = body.replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  const { blocks } = parseBody(normalized)
  const anchors = headingAnchors(blocks)

  const replace: { start: number; end: number; text: string }[] = []
  let anchor = ''
  for (const b of blocks) {
    if (b.type === 'h') anchor = anchors.get(b) ?? ''
    if (b.type !== 'code' && b.type !== 'math') continue
    const lang = b.type === 'math' ? 'math' : b.lang || 'code'
    const code = b.code ?? ''
    const n = code === '' ? 0 : code.split('\n').length
    if (n <= maxLines || (langs && !langs.includes(lang))) continue
    const summary = opts.summarize ? opts.summarize(lang, code) : getFence(lang)?.summarize?.(code)
    const label = [summary, `${n} lines`, anchor ? `#${anchor}` : ''].filter(Boolean).join(', ')
    replace.push({ start: b.line!, end: b.endLine!, text: `[${lang}: ${label}]` })
  }
  for (const r of replace.reverse()) lines.splice(r.start, r.end - r.start + 1, r.text)
  return lines.join('\n')
}
