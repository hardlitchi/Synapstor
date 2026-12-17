/**
 * =============================================================================
 * Markdown 本文 → Block[]（段の読み取り）
 * =============================================================================
 * vellum の fromMarkdown() の本文部分を土台にしている。1 行ずつ見て段の種類を決める
 * 作りはそのままに、次を変えた（詳しくは VELLUM.md の変更履歴）:
 *   ・段落は空行まで続く（vellum は 1 行 = 1 段落だった）。改行は BreakPart として残す
 *   ・箇条書きは字下げした中身（2 段落目・入れ子・コード）を children に持つ木にした
 *   ・脚注・参照リンクの定義・setext 見出し・字下げコード・3 列以上の表と桁揃えを読む
 *   ・# 見出しを title に回さない（Synapstor の title はメタデータの列にあるため）
 *   ・書きかた（マーカー・空行の数・フェンス・行の原文）を覚え、serialize で同じに戻す
 *
 * 引用と箇条書きは「接頭辞を外した行」をもう一度この関数に通して読む（入れ子を素直に扱うため）。
 * そのとき行番号がずれないよう、offset に親の行番号を渡す。
 */
import { getFence } from './fences.js'
import { EMPTY_CONTEXT, parseDestination, parseInline, partsToText } from './inline.js'
import { alertPattern } from './spec/alerts.js'
import { INCLUDE_PATTERN } from './spec/include.js'
import { STYLE_MARK_PATTERN } from './spec/style.js'
import { MATH_BLOCK_CLOSE_PATTERN, parseMathBlockOpen } from './spec/math.js'
import type { Block, FenceStyle, InlineContext } from './types.js'
import {
  ATX,
  FOOTNOTE_DEF,
  LINK_DEF,
  QUOTE,
  SETEXT,
  THEMATIC,
  dedent,
  htmlBlockEnd,
  interruptsParagraph,
  isBlank,
  isFenceEnd,
  isHtmlBlockStart,
  isTableStart,
  leadingWidth,
  listContentColumn,
  matchListItem,
  parseAlign,
  parseFenceStart,
  splitTableRow,
  startsBlock,
} from './lines.js'

export {
  collectDefinitions,
  dedent,
  htmlBlockEnd,
  isBlank,
  isFenceEnd,
  isHtmlBlockStart,
  leadingWidth,
  listContentColumn,
  parseAlign,
  parseFenceStart,
  splitTableRow,
} from './lines.js'
export type { FenceInfo } from './lines.js'

/* ---------------------------------------------------------------------------
 * 本体
 * ------------------------------------------------------------------------- */

export interface ParsedBlocks {
  blocks: Block[]
  /** 最後の段の後ろにある空行の数（本文が改行で終わっていれば 1 以上）。 */
  tail: number
}

/**
 * 行の並びを段に分ける。
 * @param lines  本文を '\n' で分けたもの（最後の改行の後ろの空文字も含める）
 * @param ctx    collectDefinitions() の結果
 * @param offset lines[0] が本文の何行目か（入れ子を読むとき用）
 * @param depth  箇条書きの入れ子の深さ（Block.indent に入れる）
 */
export function parseBlockLines(lines: string[], ctx: InlineContext = EMPTY_CONTEXT, offset = 0, depth = 0): ParsedBlocks {
  const blocks: Block[] = []
  let blank = 0
  let i = 0

  const push = (block: Block, start: number, end: number): void => {
    block.blank = blank
    block.line = offset + start
    block.endLine = offset + end
    blocks.push(block)
    blank = 0
  }

  while (i < lines.length) {
    const line = lines[i]!

    if (isBlank(line)) {
      blank++
      i++
      continue
    }

    // 字下げ 4 つ以上はコード（段落の途中は除く。そこは段落の続きとして下で読む）
    if (leadingWidth(line) >= 4) {
      let end = i
      for (let j = i + 1; j < lines.length; j++) {
        if (isBlank(lines[j]!)) continue
        if (leadingWidth(lines[j]!) >= 4) end = j
        else break
      }
      const code = lines.slice(i, end + 1).map((l) => (isBlank(l) ? '' : dedent(l, 4))).join('\n')
      push({ type: 'code', code, lang: '', indented: true }, i, end)
      i = end + 1
      continue
    }

    // コードフェンス。閉じが無ければ文書の終わりまで（vellum と同じ）
    const fence = parseFenceStart(line)
    if (fence) {
      let j = i + 1
      while (j < lines.length && !isFenceEnd(lines[j]!, fence)) j++
      let codeEnd = j
      // 閉じないまま終わったときは、末尾の空行を中身に入れない（本文の最後の改行として残すため）
      if (j >= lines.length) while (codeEnd > i + 1 && isBlank(lines[codeEnd - 1]!)) codeEnd--
      const code = lines.slice(i + 1, codeEnd).join('\n')
      const style: FenceStyle = { char: fence.char, length: fence.length }
      if (fence.indent) style.indent = fence.indent
      if (j < lines.length) style.closeRaw = lines[j]!
      else style.unclosed = true
      const lang = (fence.info.trim().split(/\s+/)[0] ?? '').toLowerCase()
      const end = j < lines.length ? j : Math.max(i, codeEnd - 1)
      if (lang === 'math') {
        push({ type: 'math', code, mathNotation: 'fence', info: fence.info, fence: style }, i, end)
      } else {
        const block: Block = { type: 'code', code, lang, info: fence.info, fence: style }
        const handler = getFence(lang)
        if (handler?.parse) {
          try {
            block.params = handler.parse(code)
          } catch (e) {
            block.paramsError = e instanceof Error ? e.message : String(e)
          }
        }
        push(block, i, end)
      }
      i = j < lines.length ? j + 1 : codeEnd
      continue
    }

    // 数式ブロック。コードフェンスより後に判定する（``` の中の $$ を数式として食べないため）
    const trimmed = line.trim()
    const mathOpen = parseMathBlockOpen(trimmed)
    if (mathOpen) {
      if (mathOpen.inline !== undefined) {
        push({ type: 'math', code: mathOpen.inline, mathNotation: '$$1', raw: line }, i, i)
        i++
        continue
      }
      let j = i + 1
      while (j < lines.length && !MATH_BLOCK_CLOSE_PATTERN.test(lines[j]!.trim())) j++
      let codeEnd = j
      if (j >= lines.length) while (codeEnd > i + 1 && isBlank(lines[codeEnd - 1]!)) codeEnd--
      const block: Block = { type: 'math', code: lines.slice(i + 1, codeEnd).join('\n'), mathNotation: '$$', raw: line }
      block.fence = j < lines.length ? { char: '`', length: 0, closeRaw: lines[j]! } : { char: '`', length: 0, unclosed: true }
      push(block, i, j < lines.length ? j : Math.max(i, codeEnd - 1))
      i = j < lines.length ? j + 1 : codeEnd
      continue
    }

    // 埋め込み（<!-- include: パス#見出し -->）。HTML コメントとして食われる前に見る
    const include = trimmed.match(INCLUDE_PATTERN)
    if (include) {
      const block: Block = { type: 'inc', target: include[1]!.trim(), raw: line }
      const section = (include[2] ?? '').trim()
      if (section) block.section = section
      push(block, i, i)
      i++
      continue
    }

    // 型の印（<!-- style: 名前 -->、decisions §43）。1 行で閉じるコメントなので、真下の表・段落はふつうに読まれる。
    // 'html' の段にしないのは、描画で真下の段に class を渡すため（表・段落の Block の形は変えない）
    const style = trimmed.match(STYLE_MARK_PATTERN)
    if (style) {
      push({ type: 'style', styleName: style[1]!, raw: line }, i, i)
      i++
      continue
    }

    if (isHtmlBlockStart(line)) {
      const end = htmlBlockEnd(lines, i)
      push({ type: 'html', html: lines.slice(i, end + 1).join('\n') }, i, end)
      i = end + 1
      continue
    }

    const atx = line.match(ATX)
    if (atx) {
      push(parseAtx(atx, ctx), i, i)
      i++
      continue
    }

    if (THEMATIC.test(line)) {
      push({ type: 'hr', raw: line }, i, i)
      i++
      continue
    }

    if (QUOTE.test(line)) {
      let end = i
      while (end + 1 < lines.length && QUOTE.test(lines[end + 1]!)) end++
      push(parseQuote(lines.slice(i, end + 1), ctx, offset + i, depth), i, end)
      i = end + 1
      continue
    }

    const fn = line.match(FOOTNOTE_DEF)
    if (fn) {
      const marker = `[^${fn[1]!}]:`
      const prefix = line.slice(0, line.indexOf('[^'))
      const { block, end } = parseContainerItem(lines, i, {
        indentRaw: prefix,
        marker,
        spacing: fn[2]!,
        content: fn[3]!,
        contentCol: 4,
      }, ctx, offset, depth)
      block.type = 'fn'
      block.label = fn[1]!
      delete block.marker
      delete block.indent
      if (!prefix) delete block.indentRaw
      push(block, i, end)
      i = end + 1
      continue
    }

    const item = matchListItem(line)
    if (item) {
      const { block, end } = parseContainerItem(lines, i, {
        ...item,
        contentCol: listContentColumn(item.indentRaw, item.marker, item.spacing),
      }, ctx, offset, depth)
      block.type = item.ordered ? 'n' : 'l'
      push(block, i, end)
      i = end + 1
      continue
    }

    const def = line.match(LINK_DEF)
    if (def && !def[1]!.startsWith('^')) {
      const dest = parseDestination(def[2]!)
      if (dest && dest.href !== '') {
        const block: Block = { type: 'def', label: def[1]!, href: dest.href, raw: line }
        if (dest.title !== undefined) block.title = dest.title
        push(block, i, i)
        i++
        continue
      }
    }

    if (isTableStart(lines, i)) {
      let end = i + 1
      while (end + 1 < lines.length) {
        const next = lines[end + 1]!
        if (isBlank(next) || !next.includes('|')) break
        if (ATX.test(next) || QUOTE.test(next) || parseFenceStart(next) || isHtmlBlockStart(next)) break
        end++
      }
      const rawRows = lines.slice(i, end + 1)
      const rows = rawRows.filter((_, k) => k !== 1).map(splitTableRow)
      const align = splitTableRow(rawRows[1]!).map(parseAlign)
      push({ type: 'tbl', rows, align, rawRows }, i, end)
      i = end + 1
      continue
    }

    // 段落。空行か、段落を中断できる段が来るまで続く。下線（=== / ---）が来たら setext 見出し
    let end = i
    let setext: string | undefined
    while (end + 1 < lines.length) {
      const next = lines[end + 1]!
      if (SETEXT.test(next) && !isBlank(next)) {
        setext = next
        break
      }
      if (interruptsParagraph(lines, end + 1)) break
      end++
    }
    const text = lines.slice(i, end + 1).join('\n')
    if (setext !== undefined) {
      const parts = parseInline(text, ctx)
      push({ type: 'h', level: setext.trim().startsWith('=') ? 1 : 2, parts, text: partsToText(parts).trim(), setext }, i, end + 1)
      i = end + 2
      continue
    }
    push({ type: 'p', parts: parseInline(text, ctx) }, i, end)
    i = end + 1
  }

  return { blocks, tail: blank }
}

function parseAtx(m: RegExpMatchArray, ctx: InlineContext): Block {
  const indentRaw = m[1]!
  const hashes = m[2]!
  const rest = m[3]!
  const spacing = rest.match(/^[ \t]*/)![0]
  let content = rest.slice(spacing.length)
  // 閉じの # 列（`## 見出し ##`）と末尾の空白を末尾から線形走査で外す（中身が # だけなら中身ごと閉じ、CommonMark）
  const { body, closing } = extractAtxClosing(content)
  content = body
  const parts = parseInline(content, ctx)
  const block: Block = { type: 'h', level: hashes.length, parts, text: partsToText(parts).trim() }
  if (indentRaw) block.indentRaw = indentRaw
  // 中身が空のときは空白の有無が書き戻しの形を決めるので、既定（1 つ）でも覚える
  if (spacing !== ' ' || content === '') block.spacing = spacing
  if (closing) block.closing = closing
  return block
}

function extractAtxClosing(content: string): { body: string; closing: string } {
  let endNoSpace = content.length
  while (endNoSpace > 0 && (content[endNoSpace - 1] === ' ' || content[endNoSpace - 1] === '\t')) endNoSpace--
  let hashStart = endNoSpace
  while (hashStart > 0 && content[hashStart - 1] === '#') hashStart--
  if (hashStart < endNoSpace && (hashStart === 0 || content[hashStart - 1] === ' ' || content[hashStart - 1] === '\t')) {
    let closeStart = hashStart
    while (closeStart > 0 && (content[closeStart - 1] === ' ' || content[closeStart - 1] === '\t')) closeStart--
    return { body: content.slice(0, closeStart), closing: content.slice(closeStart) }
  }
  if (endNoSpace < content.length) {
    return { body: content.slice(0, endNoSpace), closing: content.slice(endNoSpace) }
  }
  return { body: content, closing: '' }
}

function parseQuote(qlines: string[], ctx: InlineContext, offset: number, depth: number): Block {
  const prefixes: string[] = []
  const inner = qlines.map((l) => {
    const m = l.match(/^ {0,3}> ?/)!
    prefixes.push(m[0])
    return l.slice(m[0].length)
  })
  const block: Block = { type: 'q' }
  let start = 0
  // GitHub と同じく、[!NOTE] が 1 行目に単独で書かれているときだけ Alert として読む
  const alert = inner[0]?.match(alertPattern())
  if (alert && (alert[2] ?? '').trim() === '') {
    block.alertType = alert[1]!.toLowerCase() as Block['alertType']
    block.raw = inner[0]!
    start = 1
  }
  const parsed = parseBlockLines(inner.slice(start), ctx, offset + start, depth)
  block.children = parsed.blocks
  if (parsed.tail) block.tail = parsed.tail
  block.prefixes = prefixes
  return block
}

interface ItemStart {
  indentRaw: string
  marker: string
  spacing: string
  content: string
  contentCol: number
}

/**
 * 箇条書きの 1 項目（と脚注の定義）を読む。
 * 中身は「1 行目の残り」+「開始桁まで字下げされた後続の行」（+ 段落の怠惰な続き行）。
 * 字下げを外した中身をもう一度 parseBlockLines に通し、最初の段落を parts に、残りを children にする。
 */
function parseContainerItem(
  lines: string[],
  start: number,
  item: ItemStart,
  ctx: InlineContext,
  offset: number,
  depth: number,
): { block: Block; end: number } {
  const { contentCol } = item
  const content: string[] = [item.content]
  let end = start
  let lastWasParagraph = item.content.trim() !== '' && !parseFenceStart(item.content)
  let j = start + 1
  while (j < lines.length) {
    const line = lines[j]!
    if (isBlank(line)) {
      // 空行は、その後ろに字下げされた続きがあるときだけ項目に含める
      let k = j
      while (k < lines.length && isBlank(lines[k]!)) k++
      if (k < lines.length && leadingWidth(lines[k]!) >= contentCol) {
        for (let b = j; b < k; b++) content.push('')
        j = k
        lastWasParagraph = false
        continue
      }
      break
    }
    if (leadingWidth(line) >= contentCol) {
      const d = dedent(line, contentCol)
      content.push(d)
      end = j
      lastWasParagraph = !parseFenceStart(d) && !isBlank(d)
      j++
      continue
    }
    // 字下げの足りない行は、段落の続き（怠惰な続き行）のときだけ含める
    if (lastWasParagraph && !startsBlock(lines, j)) {
      content.push(dedent(line, contentCol))
      end = j
      j++
      continue
    }
    break
  }

  const block: Block = { type: 'l', indentRaw: item.indentRaw, marker: item.marker, spacing: item.spacing, indent: depth }

  // タスクリスト（- [ ] / - [x]）。チェック印は後ろの空白まで原文で覚える
  const todo = content[0]!.match(/^\[([ xX])\](?:[ \t]+|$)/)
  if (todo) {
    block.isTodo = true
    block.checked = todo[1] !== ' '
    block.checkMark = todo[0]
    content[0] = content[0]!.slice(todo[0].length)
  }

  const parsed = parseBlockLines(content, ctx, offset + start, depth + 1)
  const first = parsed.blocks[0]
  if (first && first.type === 'p' && first.blank === 0 && content[0]!.trim() !== '') {
    block.parts = first.parts
    const rest = parsed.blocks.slice(1)
    if (rest.length > 0) block.children = rest
  } else if (parsed.blocks.length > 0) {
    block.children = parsed.blocks
  }
  if (parsed.tail) block.tail = parsed.tail
  return { block, end }
}
