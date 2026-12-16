import { parseBody, partsToText, serialize, type Block } from '@synapstor/markdown-core'

/**
 * =============================================================================
 * Markdown 本文 → スライド単位の分割（DOM 非依存）
 * =============================================================================
 * スライド表示モード（SlideViewer.vue）とスライド形式 HTML 出力（exportHtml.ts）の両方で使う。
 *
 * 分割規則:
 * 1. 本文に水平線（`---` / `***` / `___`、Block.type === 'hr'）が 1 つ以上あれば、
 *    水平線をスライドの区切りとして分割する。コードフェンス内の `---` は markdown-core が
 *    code ブロックとして読むため誤爆しない。
 * 2. 水平線が無ければ、h1 / h2 見出し（`#` / `##`）の直前で分割する。
 *    最初の見出しより前に導入ブロックがある場合は、それも 1 枚のスライドにする。
 * 3. 見出しも無ければ、本文全体を 1 枚のスライドにする。
 *
 * 参照リンク定義（Block.type === 'def'）は描画時には見えないため、それだけのスライドは作らず、
 * 各スライドの末尾に添えて参照リンクが解決できるように保つ。型の印（'style'）だけのスライドも作らない。
 */

export interface SlideChunk {
  /** このスライドの Markdown 本文（描画用） */
  markdown: string
  /** このスライドに含まれるブロック列（def を除く） */
  blocks: Block[]
  /** スライド内の最初の見出しテキスト（目次・ナビゲーション用） */
  title: string | null
}

function headingText(block: Block): string {
  if (block.text !== undefined) return block.text.trim()
  if (block.parts) return partsToText(block.parts).trim()
  return ''
}

function groupTitle(blocks: readonly Block[]): string | null {
  for (const block of blocks) {
    if (block.type === 'h') {
      const text = headingText(block)
      if (text) return text
    }
  }
  return null
}

export function splitSlides(body: string): SlideChunk[] {
  const { blocks } = parseBody(body)
  if (blocks.length === 0) return []

  const defs = blocks.filter((b) => b.type === 'def')
  const contentBlocks = blocks.filter((b) => b.type !== 'def')
  if (contentBlocks.length === 0) return []

  const hasHr = contentBlocks.some((b) => b.type === 'hr')
  const groups: Block[][] = []
  let current: Block[] = []

  if (hasHr) {
    for (const block of contentBlocks) {
      if (block.type === 'hr') {
        if (current.length > 0) {
          groups.push(current)
          current = []
        }
      } else {
        current.push(block)
      }
    }
    if (current.length > 0) groups.push(current)
  } else {
    for (const block of contentBlocks) {
      const isSplitHeading = block.type === 'h' && (block.level === 1 || block.level === 2)
      if (isSplitHeading && current.length > 0) {
        groups.push(current)
        current = []
      }
      current.push(block)
    }
    if (current.length > 0) groups.push(current)
  }

  // 型の印（decisions §43）だけのスライドは作らない。`---` の直前に置いた印は何も飾らず、白紙の 1 枚になるだけなので
  return groups.filter((group) => group.some((b) => b.type !== 'style')).map((group) => ({
    markdown: serialize(defs.length > 0 ? [...group, ...defs] : group),
    blocks: group,
    title: groupTitle(group),
  }))
}
