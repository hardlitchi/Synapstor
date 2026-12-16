// 型（decisions §43）を要素に当てる部分のうち DOM の要らないところ（class から名前を取る・書き出しの style 属性の文字）。
import { sampleBlockStyles, type Design } from '@synapstor/shared'
import { describe, expect, it } from 'vitest'

import { blockStyleText, styleNameOf } from './blockStyles'
import { markdownToHtml } from './markdownHtml'

const el = (...classes: string[]) => ({ classList: classes }) as unknown as Element
const design: Design = { version: 1, blockStyles: sampleBlockStyles() }

describe('styleNameOf', () => {
  it('md-style-<名前> が 1 つだけのときに名前を返す', () => {
    expect(styleNameOf(el('md-style-report', 'md-styled'))).toBe('report')
    expect(styleNameOf(el('md-styled'))).toBeNull()
    expect(styleNameOf(el('md-style-a', 'md-style-b', 'md-styled'))).toBeNull()
    expect(styleNameOf(el('md-style--x'))).toBeNull()
    expect(styleNameOf(el('md-style-A'))).toBeNull()
  })
})

describe('blockStyleText（書き出しの style 属性）', () => {
  it('対応表の変数だけを ; で並べる。種類違い・無い名前・constructor は空', () => {
    expect(blockStyleText(design, 'paragraph', 'caution')).toBe('--design-block-bg: #f5efe0; --design-block-color: #3d2a14; --design-block-padding: var(--space-3) var(--space-4)')
    expect(blockStyleText(design, 'table', 'report')).toBe('--design-table-head-bg: #1f3a5f; --design-table-head-color: #ffffff; --design-table-rule: #9fb3c8')
    expect(blockStyleText(design, 'table', 'caution')).toBe('')
    expect(blockStyleText(design, 'table', 'constructor')).toBe('')
    expect(blockStyleText({ version: 1 }, 'table', 'report')).toBe('')
  })
})

describe('描画の class', () => {
  it('印の付いた表・段落にだけ class が付く（sanitize の前）', () => {
    const html = markdownToHtml('<!-- style: report -->\n| a |\n| - |\n| 1 |\n\n<!-- style: caution -->\n段落\n\n<p class="md-styled">生</p>\n', { nodeIdForPath: () => null })
    expect(html).toContain('<table class="md-style-report md-styled">')
    expect(html).toContain('<p class="md-style-caution md-styled">段落</p>')
  })
})
