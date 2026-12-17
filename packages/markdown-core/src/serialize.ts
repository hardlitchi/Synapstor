/**
 * =============================================================================
 * Block[] → Markdown 本文（段の書き出し）
 * =============================================================================
 * vellum の toMarkdown() の本文部分を土台にしている。vellum は「決まった書きかた」で
 * 出していたので、番号の振り直し・表の区切り行・空行の数などが往復で変わっていた。
 * ここでは parse が覚えた書きかた（marker / blank / rawRows / fence …）があればそれを使い、
 * 無いとき（編集画面やエージェントが作った段）だけ既定の書きかたで出す。
 *
 * 対応する記法を増やすときは block.ts と **両方** を直すこと（vellum の注意書きと同じ。
 * 片方だけ直すと、書き戻すたびに内容が消える）。往復のテストが落ちるので気付ける。
 */
import { isFenceEnd, leadingWidth, listContentColumn, parseAlign, splitTableRow } from './block.js'
import { formatDestination, parseDestination, serializeInline } from './inline.js'
import { INCLUDE_PATTERN } from './spec/include.js'
import { parseMathBlockOpen } from './spec/math.js'
import { STYLE_MARK_PATTERN } from './spec/style.js'
import type { Block, TableAlign } from './types.js'

const isListItem = (b: Block | undefined): boolean => b !== undefined && (b.type === 'l' || b.type === 'n')

/** blank が省略された段の手前の空行の数。続く箇条書き・定義はくっつけ、それ以外は 1 行空ける。 */
function defaultBlank(prev: Block | undefined, cur: Block): number {
  if (!prev) return 0
  if (isListItem(prev) && prev.type === cur.type) return 0
  if (prev.type === 'def' && cur.type === 'def') return 0
  return 1
}

/**
 * 段の並びを Markdown にする。
 * @param tail 最後の段の後ろに置く改行の数（parse の tail。文書なら普通 1）
 */
export function serializeBlocks(blocks: Block[], tail = 0): string {
  if (blocks.length === 0) return '\n'.repeat(Math.max(0, tail - 1))
  let out = ''
  const counters: number[] = []
  blocks.forEach((block, k) => {
    const prev = blocks[k - 1]
    const blank = block.blank ?? defaultBlank(prev, block)
    if (k > 0) out += '\n'
    out += '\n'.repeat(blank)
    // 番号付きの項目にマーカーの原文が無いときだけ連番を振る（vellum と同じ数えかた）
    if (block.type === 'n') {
      const continuing = prev?.type === 'n' && blank <= 1
      const level = leadingWidth(block.indentRaw ?? '')
      if (!continuing) counters.length = 0
      counters[level] = (counters[level] ?? 0) + 1
      counters.length = level + 1
      out += serializeBlock(block, counters[level])
    } else {
      counters.length = 0
      out += serializeBlock(block, 0)
    }
  })
  return out + '\n'.repeat(tail)
}

function serializeBlock(block: Block, ordinal: number): string {
  switch (block.type) {
    case 'p':
      return serializeInline(block.parts)
    case 'h':
      return serializeHeading(block)
    case 'hr':
      return block.raw ?? '---'
    case 'q':
      return serializeQuote(block)
    case 'l':
    case 'n':
    case 'fn':
      return serializeItem(block, ordinal)
    case 'tbl':
      return serializeTable(block)
    case 'code':
      return serializeCode(block)
    case 'math':
      return serializeMath(block)
    case 'inc': {
      if (block.raw !== undefined) {
        const m = block.raw.trim().match(INCLUDE_PATTERN)
        if (m && m[1]!.trim() === block.target && (m[2] ?? '').trim() === (block.section ?? '')) return block.raw
      }
      return `<!-- include: ${block.target ?? ''}${block.section ? `#${block.section}` : ''} -->`
    }
    case 'style': {
      // 名前が同じなら原文のまま（空白の入れかたを変えない）
      const m = block.raw?.trim().match(STYLE_MARK_PATTERN)
      if (m && m[1] === block.styleName) return block.raw!
      return `<!-- style: ${block.styleName ?? ''} -->`
    }
    case 'html':
      // 読んだときの姿のまま書き戻す（1 文字も変えない）
      return block.html ?? ''
    case 'def': {
      if (block.raw !== undefined) {
        const m = block.raw.match(/^ {0,3}\[((?:[^\]\\\n]|\\.)+)\]:[ \t]*((?:[^ \t\n].*)?)$/)
        const d = m ? parseDestination(m[2]!) : null
        if (m && d && m[1] === block.label && d.href === block.href && d.title === block.title) return block.raw
      }
      return `[${block.label ?? ''}]: ${formatDestination(block.href ?? '', block.title)}`
    }
  }
}

function serializeHeading(block: Block): string {
  const content = block.parts ? serializeInline(block.parts) : (block.text ?? '')
  if (block.setext !== undefined && /^[=-]/.test(block.setext.trim())) {
    const wantEq = (block.level ?? 1) === 1
    const underline = block.setext.trim().startsWith('=') === wantEq ? block.setext : wantEq ? '===' : '---'
    return `${content}\n${underline}`
  }
  const hashes = '#'.repeat(Math.min(6, Math.max(1, block.level ?? 2)))
  const spacing = block.spacing ?? (content === '' ? '' : ' ')
  return `${block.indentRaw ?? ''}${hashes}${spacing}${content}${block.closing ?? ''}`
}

function serializeQuote(block: Block): string {
  const inner: string[] = []
  if (block.alertType) {
    const again = block.raw?.match(/^\[!(\w+)\]\s*$/)
    inner.push(again && again[1]!.toLowerCase() === block.alertType ? block.raw! : `[!${block.alertType.toUpperCase()}]`)
  }
  if (block.children && block.children.length > 0) {
    inner.push(...serializeBlocks(block.children, block.tail ?? 0).split('\n'))
  } else if (block.tail) {
    inner.push(...'\n'.repeat(block.tail - 1).split('\n'))
  }
  if (inner.length === 0) inner.push('')
  const usePrefixes = block.prefixes !== undefined && block.prefixes.length === inner.length
  return inner
    .map((line, k) => {
      if (usePrefixes) {
        const p = block.prefixes![k]!
        // 空白なしの「>」の直後に空白で始まる中身を置くと、読み直したときにその空白が接頭辞に
        // 吸われてしまう。そういう組み合わせのときだけ既定の「> 」に戻す
        if (p.endsWith(' ') || line === '' || !/^[ \t]/.test(line)) return p + line
      }
      return line === '' ? '>' : `> ${line}`
    })
    .join('\n')
}

function serializeItem(block: Block, ordinal: number): string {
  let marker: string
  if (block.type === 'fn') marker = `[^${block.label ?? ''}]:`
  else if (block.type === 'n') marker = block.marker && /^\d+[.)]$/.test(block.marker) ? block.marker : `${ordinal || 1}.`
  else marker = block.marker && /^[-*+]$/.test(block.marker) ? block.marker : '-'

  const indentRaw = block.indentRaw ?? (block.type === 'fn' ? '' : '  '.repeat(block.indent ?? 0))
  const contentCol = block.type === 'fn' ? 4 : listContentColumn(indentRaw, marker, block.spacing ?? ' ')

  const body: Block[] = []
  if (block.parts) body.push({ type: 'p', parts: block.parts, blank: 0 })
  for (const [k, child] of (block.children ?? []).entries()) {
    // 項目の中の入れ子リストは、段落の直後に空行なしで続けるのが既定
    if (k === 0 && child.blank === undefined && isListItem(child) && block.parts) body.push({ ...child, blank: 0 })
    else body.push(child)
  }
  const lines = serializeBlocks(body, block.tail ?? 0).split('\n')

  let check = ''
  if (block.isTodo) {
    const mark = block.checkMark?.match(/^\[([ xX])\]/)
    check = mark && (mark[1] !== ' ') === !!block.checked ? block.checkMark! : `[${block.checked ? 'x' : ' '}] `
  }
  const first = lines[0] ?? ''
  const spacing = block.spacing ?? (first === '' && !check ? '' : ' ')
  const head = `${indentRaw}${marker}${spacing}${check}${first}`
  const pad = ' '.repeat(contentCol)
  return [head, ...lines.slice(1).map((l) => (l === '' ? '' : pad + l))].join('\n')
}

const ALIGN_CELL: Record<string, string> = { left: ':---', center: ':---:', right: '---:', none: '---' }

function serializeTable(block: Block): string {
  const rows = block.rows ?? [['', '']]
  const cols = rows[0]?.length ?? 2
  const align: TableAlign[] = block.align ?? []
  const raw = block.rawRows
  const same = (a: string[], b: string[]): boolean => a.length === b.length && a.every((x, k) => x === b[k])
  const out: string[] = []
  rows.forEach((row, r) => {
    const rawLine = raw?.[r === 0 ? 0 : r + 1]
    out.push(rawLine !== undefined && same(splitTableRow(rawLine), row) ? rawLine : `| ${row.join(' | ')} |`)
    if (r === 0) {
      const rawDelim = raw?.[1]
      const wanted = Array.from({ length: cols }, (_, c) => align[c] ?? null)
      const ok = rawDelim !== undefined && same(splitTableRow(rawDelim).map((c) => String(parseAlign(c))), wanted.map(String))
      out.push(ok ? rawDelim! : `| ${wanted.map((a) => ALIGN_CELL[a ?? 'none']).join(' | ')} |`)
    }
  })
  return out.join('\n')
}

/** 中身と衝突しないフェンス（vellum の buildFencedCode と同じ考えかた）。 */
function fenceFor(code: string, char: '`' | '~', min: number): string {
  let max = 0
  for (const m of code.match(char === '`' ? /^ {0,3}`{3,}/gm : /^ {0,3}~{3,}/gm) ?? []) max = Math.max(max, m.trim().length)
  return char.repeat(Math.max(3, min, max + 1))
}

function serializeFenced(code: string, info: string, block: Block): string {
  const f = block.fence
  const char = f?.char ?? '`'
  const fence = fenceFor(code, char, f?.length ?? 3)
  const open = `${f?.indent ?? ''}${fence}${info}`
  // 中身が空文字なら中身の行は無し（```` ``` ```` の直後に閉じ）とみなす
  const lines = code === '' ? [] : code.split('\n')
  if (f?.unclosed) return [open, ...lines].join('\n')
  const closeRaw = f?.closeRaw
  const close = closeRaw !== undefined && isFenceEnd(closeRaw, { char, length: fence.length }) ? closeRaw : fence
  return [open, ...lines, close].join('\n')
}

function serializeCode(block: Block): string {
  const code = String(block.code ?? '')
  if (block.indented) return code.split('\n').map((l) => (l === '' ? '' : `    ${l}`)).join('\n')
  const info = block.info !== undefined && (block.info.trim().split(/\s+/)[0] ?? '').toLowerCase() === (block.lang ?? '') ? block.info : (block.lang ?? '')
  return serializeFenced(code, info, block)
}

function serializeMath(block: Block): string {
  const code = String(block.code ?? '')
  if (block.mathNotation === 'fence') {
    const info = block.info !== undefined && /^\s*math\b/i.test(block.info) ? block.info : 'math'
    return serializeFenced(code, info, block)
  }
  if (block.mathNotation === '$$1' && !code.includes('\n')) {
    const again = block.raw !== undefined ? parseMathBlockOpen(block.raw.trim()) : null
    return again && again.inline === code ? block.raw! : `$$ ${code} $$`
  }
  const open = block.raw !== undefined && block.raw.trim() === '$$' ? block.raw : '$$'
  if (block.fence?.unclosed) return code === '' ? open : `${open}\n${code}`
  const closeRaw = block.fence?.closeRaw
  const close = closeRaw !== undefined && closeRaw.trim() === '$$' ? closeRaw : '$$'
  return code === '' ? `${open}\n${close}` : `${open}\n${code}\n${close}`
}
