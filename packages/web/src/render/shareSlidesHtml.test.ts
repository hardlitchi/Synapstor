import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import {
  buildSlideExportDocument,
  EXPORT_SLIDE_CSP,
  EXPORT_SLIDE_SCRIPT,
  EXPORT_SLIDE_SCRIPT_HASH,
  type ExportSlide,
} from './shareSlidesHtml'

describe('buildSlideExportDocument', () => {
  const slide = (index: number, overrides: Partial<ExportSlide> = {}): ExportSlide => ({
    id: `s${index + 1}`,
    title: `スライド ${index + 1}`,
    variant: 'content',
    path: `/a/${index}`,
    html: '<p>本文</p>',
    ...overrides,
  })

  it('script はスライド操作の 1 本だけで、CSP の meta を先頭近くに置く', () => {
    const html = buildSlideExportDocument({
      title: 'テスト資料',
      exportedBy: 'たろー',
      exportedAt: new Date(2026, 10, 12, 9, 5),
      css: '',
      slides: [
        slide(0, { variant: 'cover', title: 'テスト資料', byline: '仕様 · r1', tldr: '概要' }),
        slide(1),
      ],
    })
    expect(html.match(/<script/gi)).toHaveLength(1)
    expect(html).toContain(`<script>${EXPORT_SLIDE_SCRIPT}</script>`)
    expect(html).toContain(`<meta http-equiv="Content-Security-Policy" content="${EXPORT_SLIDE_CSP.replace(/'/g, '&#39;')}">`)
    expect(html).toContain('送り手 たろー · 2026-11-12 09:05')
    expect(html).toContain('1 / 2')
    expect(html).toContain('2 / 2')
  })

  it('CSP は EXPORT_SLIDE_SCRIPT の hash だけを許す（script を変えたら hash も直す）', () => {
    const hash = `sha256-${createHash('sha256').update(EXPORT_SLIDE_SCRIPT, 'utf8').digest('base64')}`
    expect(EXPORT_SLIDE_SCRIPT_HASH).toBe(hash)
    expect(EXPORT_SLIDE_CSP).toContain(`script-src '${hash}';`)
    expect(EXPORT_SLIDE_CSP).not.toMatch(/script-src[^;]*unsafe/)
    expect(EXPORT_SLIDE_SCRIPT).not.toMatch(/<\/script/i)
  })

  it('表題・パス・送り手名をエスケープする', () => {
    const html = buildSlideExportDocument({
      title: '<b>t</b>',
      exportedBy: '<img src=x>',
      exportedAt: new Date(),
      css: '',
      slides: [slide(0, { variant: 'cover', title: '<script>alert(1)</script>', path: '/x/<y>' })],
    })
    expect(html).not.toContain('<script>alert(1)')
    expect(html).not.toContain('<img src=x>')
    expect(html).toContain('&lt;b&gt;t&lt;/b&gt;')
    expect(html).toContain('/x/&lt;y&gt;')
  })

  it('操作バーと目次は最初 hidden にしておき、script 実行時に見せる', () => {
    const html = buildSlideExportDocument({
      title: 't',
      exportedBy: '',
      exportedAt: new Date(),
      css: '',
      slides: [slide(0)],
    })
    expect(html).toContain('<div class="deck-bar" role="toolbar" aria-label="スライド操作" hidden>')
    expect(html).toContain('<nav class="deck-toc" aria-label="スライド一覧" hidden>')
  })
})

describe('スライドのデザイン（decisions §42）', () => {
  it('内容のスライドに色と書体の変数だけを style 属性で置き、CSP は変えない', () => {
    const html = buildSlideExportDocument({
      title: 't',
      exportedBy: '',
      exportedAt: new Date(2026, 11, 3),
      css: '',
      slides: [{ id: 's1', title: 'a', variant: 'content', html: '<p>x</p>', design: { version: 1, body: { size: 20, color: '#112233', paper: '#f5efe0' } } }],
    })
    expect(html).toContain('<div class="slide-body prose" style="--design-body-color: #112233; --design-paper: #f5efe0; --design-heading-color: #112233; --design-table-head-color: #112233; --design-link-color: #112233">')
    expect(html).not.toContain('--design-body-size')
    expect(html).toContain(`<meta http-equiv="Content-Security-Policy" content="${EXPORT_SLIDE_CSP.replace(/'/g, '&#39;')}">`)
  })
})
