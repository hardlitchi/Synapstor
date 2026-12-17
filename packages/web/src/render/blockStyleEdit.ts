// 編集プレビューの「この表の見た目」「この段落の見た目」（decisions §43）が本文に書く操作（DOM に依らない部分）。
// 表の特定は §41 の reorderTableRows と同じ方法（見出しの文字・行数・同じ印の何番目か）。本文とデザインを 1 回で
// 同時に書く操作は作らない（2 つの書き込みに割れ、片方が提案になると半端に残るため。team/12 §1）。
import { parse, partsToText, STYLE_MARK_PATTERN, STYLE_NAME_PATTERN, styleMarks, type Block } from '@synapstor/markdown-core'
import { findBlockStyle, type Design } from '@synapstor/shared'

import { headerText, signatureKey, type TableSignature } from './tableSort'

export type BlockStyleTarget = { kind: 'table'; sig: TableSignature } | { kind: 'paragraph'; text: string; ordinal: number }

/** 段落を見分ける文字。空白を全部落とす（和文の改行の詰め・リンクの記号の違いを吸収するため）。 */
export function paragraphKey(text: string): string {
  return text.replace(/\s+/g, '')
}

interface Located {
  block: Block
  prev: Block | undefined
}

function locateTable(blocks: Block[], sig: TableSignature): Located | null {
  const found: Located[] = []
  const want = signatureKey(sig.headers, sig.rowCount)
  const visit = (list: Block[]): void => {
    list.forEach((b, k) => {
      if (b.type === 'tbl') {
        const rows = b.rows ?? []
        if (rows.length - 1 === sig.rowCount && signatureKey((rows[0] ?? []).map(headerText), rows.length - 1) === want) found.push({ block: b, prev: list[k - 1] })
      }
      if (b.children) visit(b.children)
    })
  }
  visit(blocks)
  return found[sig.ordinal] ?? null
}

/** 段落は本文の直下のものだけ（プレビューで選べるのも .prose の直下の段落だけ）。 */
function locateParagraph(blocks: Block[], text: string, ordinal: number): Located | null {
  const want = paragraphKey(text)
  if (want === '') return null
  const found: Located[] = []
  blocks.forEach((b, k) => {
    if (b.type === 'p' && paragraphKey(partsToText(b.parts)) === want) found.push({ block: b, prev: blocks[k - 1] })
  })
  return found[ordinal] ?? null
}

/**
 * 表・段落の真上の印を置く・差し替える・外す（name が null なら外す）。印の無いものを外すときは本文をそのまま返す。
 * 見つからない・行が合わない・置ける形でない（リストの 1 行目に書いた表など）ときは null（呼び手は「できません」と伝える）。
 */
export function setBlockStyleMark(markdown: string, target: BlockStyleTarget, name: string | null): string | null {
  if (name !== null && !STYLE_NAME_PATTERN.test(name)) return null
  const doc = parse(markdown)
  const located = target.kind === 'table' ? locateTable(doc.blocks, target.sig) : locateParagraph(doc.blocks, target.text, target.ordinal)
  if (!located || located.block.line === undefined) return null
  const { block, prev } = located
  const blockLine = located.block.line

  const newline = markdown.includes('\r\n') ? '\r\n' : '\n'
  const lines = markdown.split(/\r?\n/)
  const start = doc.bodyLine + blockLine
  const line = lines[start]
  if (line === undefined) return null
  // 印の行に付ける接頭辞（引用の `> `・リストの字下げ）。表の 1 行目の原文の手前にあるものをそのまま使う
  let prefix = ''
  if (block.type === 'tbl') {
    const first = block.rawRows?.[0]?.trim()
    if (!first) return null
    const at = line.indexOf(first)
    if (at < 0) return null
    prefix = line.slice(0, at)
  } else {
    prefix = line.match(/^ {0,3}/)![0]
  }
  if (!/^[\s>]*$/.test(prefix)) return null
  const mark = name === null ? null : `<!-- style: ${name} -->`

  const hasMark = prev !== undefined && prev.type === 'style' && prev.line !== undefined && block.blank === 0
  if (hasMark) {
    const markAt = doc.bodyLine + prev.line!
    const current = lines[markAt]
    if (current === undefined || !STYLE_MARK_PATTERN.test(current.slice(current.indexOf('<!--')).trim())) return null
    if (mark === null) lines.splice(markAt, 1)
    else lines[markAt] = `${current.slice(0, current.indexOf('<!--'))}${mark}`
    return lines.join(newline)
  }
  if (mark === null) return markdown
  lines.splice(start, 0, `${prefix}${mark}`)
  return lines.join(newline)
}

export interface StyleMarkNotice {
  /** 文書全体の行（1 始まり。画面に出す数）。 */
  line: number
  name: string
  /** missing = 効いているデザインに無い、kind = 種類が違う（段落の型を表の上に書いた など）。 */
  reason: 'missing' | 'kind'
}

/**
 * 編集プレビューの「型が見つかりません」の注記（decisions §43）。書き込みの warning（core の styleMarkWarnings）と同じ判定を
 * 効いているデザインで行う。書き損じ・置き場所の誤りは保存したときの warning に任せ、ここは見た目が当たらない理由だけを出す。
 */
export function styleMarkNotices(markdown: string, design: Design): StyleMarkNotice[] {
  const out: StyleMarkNotice[] = []
  for (const mark of styleMarks(markdown)) {
    if (mark.name === null || mark.target === null) continue
    if (findBlockStyle(design, mark.target, mark.name) !== null) continue
    const other = findBlockStyle(design, mark.target === 'table' ? 'paragraph' : 'table', mark.name)
    out.push({ line: mark.line + 1, name: mark.name, reason: other ? 'kind' : 'missing' })
  }
  return out
}
