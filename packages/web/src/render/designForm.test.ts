// デザインの編集・取り込みの補助（項目の置き換え・コントラストの言い換え・知らない項目・名前の候補）。
import { describe, expect, it } from 'vitest'

import { parse, renderHtml } from '@synapstor/markdown-core'
import { parseDesign, type Design } from '@synapstor/shared'

import {
  addBlockStyle,
  addSampleBlockStyles,
  blockStyleNameFromLabel,
  blockStyleSampleMarkdown,
  contrastReport,
  designNameForNode,
  removeBlockStyle,
  renameBlockStyle,
  setBlockStyleField,
  setDesignField,
  suggestDesignName,
  unknownDesignFileKeys,
} from './designForm'

describe('setDesignField', () => {
  it('置き換えた写しを返し、標準に戻すと空の群も消す', () => {
    const a = setDesignField({ version: 1 }, 'body', 'size', 18)
    expect(a).toEqual({ version: 1, body: { size: 18 } })
    expect(setDesignField(a, 'body', 'size', undefined)).toEqual({ version: 1 })
  })
})

describe('contrastReport', () => {
  it('3:1 未満は errors、4.5:1 未満は warnings に画面の言葉で', () => {
    const r = contrastReport({ version: 1, body: { color: '#cccccc', paper: '#ffffff' } })
    expect(r.errors.map((e) => e.label)).toContain('本文の文字 × 紙')
    const w = contrastReport({ version: 1, body: { color: '#777777', paper: '#ffffff' } })
    expect(w.errors).toEqual([])
    expect(w.warnings[0]?.label).toBe('本文の文字 × 紙')
    expect(Number(w.warnings[0]?.ratio)).toBeGreaterThan(3)
  })
})

describe('unknownDesignFileKeys', () => {
  it('知らない項目をパスで返す', () => {
    expect(unknownDesignFileKeys({ format: 'synapstor-design', version: 1, name: 'a', design: { version: 1, body: { shadow: 1, size: 14 }, css: 'x' }, extra: 1 })).toEqual([
      'design.body.shadow',
      'design.css',
      'extra',
    ])
    expect(unknownDesignFileKeys('x')).toEqual([])
  })
})

describe('名前の候補', () => {
  it('重なれば -2 を付ける。規則に合わない元は design にする', () => {
    expect(suggestDesignName('report', new Set())).toBe('report')
    expect(suggestDesignName('report', new Set(['report', 'report-2']))).toBe('report-3')
    expect(suggestDesignName('Report!', new Set())).toBe('design')
    expect(suggestDesignName('a'.repeat(40), new Set(['a'.repeat(40)]))).toHaveLength(40)
  })

  it('ノードのパスの末尾から名前規則の文字だけを残す', () => {
    expect(designNameForNode('/reports/2026/Q4_Summary')).toBe('q4-summary')
    expect(designNameForNode('/notes/日本語')).toBe('node-design')
  })
})

describe('表と段落の型の編集（decisions §43）', () => {
  it('名前は表示名から作り、日本語なら t1 / p1 … の空いているもの', () => {
    expect(blockStyleNameFromLabel('Report', 'table', new Set())).toBe('report')
    expect(blockStyleNameFromLabel('報告書', 'table', new Set(['t1']))).toBe('t2')
    expect(blockStyleNameFromLabel('注意', 'paragraph', new Set())).toBe('p1')
    expect(blockStyleNameFromLabel('Report', 'table', new Set(['report']))).toBe('report-2')
  })

  it('足す・項目を変える・消す・名前を付け替える。どの段階でもスキーマに通る', () => {
    let design: Design = { version: 1 }
    const added = addBlockStyle(design, 'table')!
    design = added.design
    expect(added.name).toBe('t1')
    expect(parseDesign(design).ok).toBe(true)
    design = setBlockStyleField(design, 't1', 'bg', '#eef3f8')
    expect(design.blockStyles!.t1).toMatchObject({ bg: '#eef3f8', color: '#241e1a' })
    expect(parseDesign(design).ok).toBe(true)
    design = setBlockStyleField(design, 't1', 'color', undefined)
    expect(design.blockStyles!.t1).not.toHaveProperty('bg')
    const para = addBlockStyle(design, 'paragraph')!
    design = setBlockStyleField(para.design, para.name, 'bg', undefined)
    expect(design.blockStyles![para.name]).toMatchObject({ bg: '#f5efe0' })
    design = renameBlockStyle(design, 't1', 'report')
    expect(Object.keys(design.blockStyles!)).toEqual(['report', 'p1'])
    expect(renameBlockStyle(design, 'report', 'p1')).toBe(design)
    design = removeBlockStyle(removeBlockStyle(design, 'report'), 'p1')
    expect(design).toEqual({ version: 1 })
  })

  it('見本の型は無い名前だけを 12 個まで足す', () => {
    const once = addSampleBlockStyles({ version: 1 })
    expect(once.added).toBe(6)
    expect(addSampleBlockStyles(once.design).added).toBe(0)
    let full: Design = { version: 1 }
    for (let i = 0; i < 10; i++) full = addBlockStyle(full, 'table')!.design
    expect(addSampleBlockStyles(full).added).toBe(2)
    expect(addBlockStyle(addSampleBlockStyles(full).design, 'table')).toBeNull()
  })

  it('見本の本文は型ごとに印の付いた表・段落になり、表示名の記号は文字のまま', () => {
    const design: Design = { version: 1, blockStyles: { t1: { label: 'a|b *c*', kind: 'table' }, p1: { label: '注意', kind: 'paragraph', bg: '#ffffff', color: '#000000' } } }
    const html = renderHtml(parse(blockStyleSampleMarkdown(design)).blocks)
    expect(html).toContain('<table class="md-style-t1 md-styled"><thead><tr><th>型「a|b *c*」</th>')
    expect(html).toContain('<p class="md-style-p1 md-styled">型「注意」の段落です。')
    expect(blockStyleSampleMarkdown({ version: 1 })).toBe('')
  })

  it('コントラストの組を型の表示名で言い換える', () => {
    const r = contrastReport({ version: 1, blockStyles: { p1: { label: '注意', kind: 'paragraph', bg: '#ffffff', color: '#eeeeee' } } })
    expect(r.errors[0]?.label).toBe('型「注意」の文字 × 地')
  })
})
