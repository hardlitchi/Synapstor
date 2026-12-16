// 本文の中の型の印（<!-- style: 名前 -->、decisions §43）を拾う。書き込みの warning（core）と編集画面の注記・
// 「この表の見た目」（web）が同じ判定を使うため、DOM に依らない形でここに置く。
import { parseBody } from './analyze.js'
import { splitFrontmatter } from './frontmatter.js'
import { STYLE_MARK_LOOSE_PATTERN } from './spec/style.js'
import type { Block, BlockType } from './types.js'

export interface StyleMark {
  /** 文書全体での行（0 始まり。front matter を含めて数える）。 */
  line: number
  /** 印の行の原文。 */
  raw: string
  /** 形の合う印なら名前。`style` で始まるのに形の合わない書き損じは null。 */
  name: string | null
  /** 真下（空行なし）の段が表・段落ならその種類。それ以外（空行あり・見出し・リスト・文書の終わり）は null。 */
  target: 'table' | 'paragraph' | null
  /** 真下の段の種類（空行を挟んだときも入れる。無ければ null）。警告の文に使う。 */
  below: BlockType | null
}

export function styleMarks(markdown: string): StyleMark[] {
  const normalized = String(markdown ?? '').replace(/\r\n?/g, '\n')
  // 速く抜ける道。印は必ず `style` を含むので、無い本文は解析しない（書き込みのたびに走るため）
  if (!/<!--\s*style/i.test(normalized)) return []
  const { body, bodyLine } = splitFrontmatter(normalized)
  const { blocks } = parseBody(body)
  const out: StyleMark[] = []
  const visit = (list: Block[]): void => {
    list.forEach((b, k) => {
      const next = list[k + 1]
      if (b.type === 'style' || (b.type === 'html' && STYLE_MARK_LOOSE_PATTERN.test((b.html ?? '').split('\n')[0]!.trim()))) {
        const adjacent = next !== undefined && next.blank === 0
        out.push({
          line: bodyLine + (b.line ?? 0),
          raw: b.type === 'style' ? (b.raw ?? '') : (b.html ?? '').split('\n')[0]!,
          name: b.type === 'style' ? (b.styleName ?? null) : null,
          target: adjacent && next.type === 'tbl' ? 'table' : adjacent && next.type === 'p' ? 'paragraph' : null,
          below: next?.type ?? null,
        })
      }
      if (b.children) visit(b.children)
    })
  }
  visit(blocks)
  return out
}
